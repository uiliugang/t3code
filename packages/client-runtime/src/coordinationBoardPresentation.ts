import type {
  CoordinationBoardCircuitState,
  CoordinationBoardGuardrails,
  CoordinationBoardMemberStatus,
  CoordinationBoardWakeOutcome,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-i18n";

export type BoardBodySegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "mention"; readonly handle: string };

const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const HANDLE_CHAR = /[a-z0-9_-]/;
const HANDLE_CHAR_CASE_INSENSITIVE = /[a-z0-9_-]/i;
const PREVIOUS_HANDLE_CHAR = /[a-z0-9_@]/i;
const BROADCAST_BODY_PATTERN = /(?:^|[^a-z0-9_@])@(?:all|everyone|here)\b/i;
const BROADCAST_STAR_PATTERN = /@\*/;

/** The two-digit board message sequence label, e.g. `#01`, `#12`, `#100`. */
export function formatBoardSeq(seq: number): string {
  return `#${String(seq).padStart(2, "0")}`;
}

/**
 * Splits a board message body into plain text and known `@handle` mentions so the UI can render
 * mention chips without interpreting the body as markup. The concatenated segments always equal
 * the input body.
 */
export function parseBoardBodySegments(
  body: string,
  memberHandles: ReadonlySet<string>,
): ReadonlyArray<BoardBodySegment> {
  const segments: Array<BoardBodySegment> = [];
  let textStart = 0;
  let index = 0;
  while (index < body.length) {
    const at = body.indexOf("@", index);
    if (at === -1) break;
    const previous = at === 0 ? undefined : body[at - 1];
    if (previous !== undefined && PREVIOUS_HANDLE_CHAR.test(previous)) {
      index = at + 1;
      continue;
    }
    let end = at + 1;
    while (end < body.length && HANDLE_CHAR.test(body[end]!)) end += 1;
    const token = body.slice(at + 1, end);
    const next = body[end];
    const completeToken = next === undefined || !HANDLE_CHAR_CASE_INSENSITIVE.test(next); // regex matches one char
    if (
      completeToken &&
      HANDLE_PATTERN.test(token) &&
      memberHandles.has(token) &&
      token.length <= 24
    ) {
      if (at > textStart) {
        segments.push({ kind: "text", text: body.slice(textStart, at) });
      }
      segments.push({ kind: "mention", handle: token });
      textStart = end;
      index = end;
      continue;
    }
    index = at + 1;
  }
  if (textStart < body.length) {
    segments.push({ kind: "text", text: body.slice(textStart) });
  }
  return segments;
}

export interface BoardInputMentions {
  /** Unique active member handles mentioned in the body, in first-seen order. */
  readonly mentions: ReadonlyArray<string>;
  /** True when the body names a forbidden broadcast target (`@all`, `@everyone`, `@here`, `@*`). */
  readonly hasForbiddenBroadcast: boolean;
}

export function extractBoardInputMentions(
  body: string,
  memberHandles: ReadonlySet<string>,
): BoardInputMentions {
  const mentions: Array<string> = [];
  for (const segment of parseBoardBodySegments(body, memberHandles)) {
    if (segment.kind !== "mention") continue;
    if (!mentions.includes(segment.handle)) mentions.push(segment.handle);
  }
  return {
    mentions,
    hasForbiddenBroadcast: BROADCAST_BODY_PATTERN.test(body) || BROADCAST_STAR_PATTERN.test(body),
  };
}

export function boardMemberStatusMessage(status: CoordinationBoardMemberStatus): Msg | string {
  switch (status) {
    case "working":
      return msg({ context: "coordination board member status" })`Working`;
    case "waiting":
      return msg({ context: "coordination board member status" })`Waiting`;
    case "completed":
      return msg({ context: "coordination board member status" })`Completed`;
    case "blocked_approval":
      return msg({ context: "coordination board member status" })`Blocked on approval`;
    case "offline":
      return msg({ context: "coordination board member status" })`Offline`;
  }
}

export function boardWakeStatusMessage(
  wake: CoordinationBoardWakeOutcome,
  guardrails?: CoordinationBoardGuardrails,
): Msg | string {
  const handle = wake.handle;
  switch (wake.status) {
    case "queued":
      return msg`Queued wake for @${{ handle }}`;
    case "dispatched":
      return msg`Woke @${{ handle }} · 0-token sleep`;
    case "skipped_already_working":
      return msg`@${{ handle }} is already working`;
    case "skipped_not_requested":
      switch (wake.reason) {
        case "self_mention":
          return msg({ context: "coordination board wake outcome" })`Skipped self-mention`;
        case "board_paused":
          return msg({ context: "coordination board wake outcome" })`Board paused, wake skipped`;
        case "board_closed":
          return msg({ context: "coordination board wake outcome" })`Board closed, wake skipped`;
        default:
          return msg`Wake not requested for @${{ handle }}`;
      }
    case "blocked_ping_pong":
      if (wake.reason === "circuit_open") {
        return msg({
          context: "coordination board wake outcome",
        })`Circuit breaker open, wake blocked`;
      }
      return guardrails === undefined
        ? msg({ context: "coordination board wake outcome" })`Ping-pong limit reached`
        : msg`Ping-pong limit (${{ count: guardrails.maxPairConsecutiveWakes }}/${{ limit: guardrails.maxPairConsecutiveWakes }})`;
    case "blocked_rate_limit":
      if (wake.reason === "max_auto_wakes_per_post") {
        return msg`Too many auto-wakes in one post for @${{ handle }}`;
      }
      if (wake.reason === "circuit_open") {
        return msg({
          context: "coordination board wake outcome",
        })`Circuit breaker open, wake blocked`;
      }
      return guardrails === undefined
        ? msg({ context: "coordination board wake outcome" })`Board auto-wake budget reached`
        : msg`Board auto-wake budget (${{ count: guardrails.maxBoardAutoWakes }}/${{ limit: guardrails.maxBoardAutoWakes }})`;
    case "blocked_cooldown":
      return msg`@${{ handle }} is cooling down`;
    case "blocked_permission":
      switch (wake.reason) {
        case "runtime_mode_limit":
        case "runtime_mode_escalation_denied":
        case "interaction_mode_limit":
        case "interaction_mode_escalation_denied":
          return msg`Wake blocked by mode limit: @${{ handle }} cannot be escalated`;
        case "capability_denied":
          return msg`Wake blocked: permission denied for @${{ handle }}`;
        default:
          return msg`Wake blocked by permission or mode limit for @${{ handle }}`;
      }
    case "blocked_waiting_for_human":
      return msg`@${{ handle }} is waiting for human input`;
    case "blocked_offline":
      if (wake.reason === "peer_unreachable" || wake.reason === "peer_links_unavailable") {
        return msg`@${{ handle }} is unreachable`;
      }
      return msg`@${{ handle }} is offline`;
    case "failed":
      return msg`Wake failed for @${{ handle }}`;
  }
}

export function boardCircuitReasonMessage(
  circuitState: CoordinationBoardCircuitState,
): Msg | string {
  if (circuitState.trippedReason === "pair_ping_pong") {
    const pair = circuitState.trippedPair;
    if (pair !== null) {
      return msg`@${{ a: pair[0] }} ↔ @${{ b: pair[1] }} ping-pong limit (${{ streak: circuitState.pairStreakMax }}/${{ limit: circuitState.pairStreakLimit }})`;
    }
    return msg`Ping-pong limit (${{ streak: circuitState.pairStreakMax }}/${{ limit: circuitState.pairStreakLimit }})`;
  }
  if (circuitState.trippedReason === "board_rate_limit") {
    return msg`Board auto-wake budget reached (${{ count: circuitState.autoWakesInWindow }}/${{ limit: circuitState.autoWakesLimit }})`;
  }
  return msg({ context: "coordination board circuit breaker" })`Circuit breaker open`;
}
