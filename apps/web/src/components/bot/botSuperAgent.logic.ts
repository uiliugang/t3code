import type {
  BotRouterInboxItem,
  BotRouterInboxItemKind,
  BotWatchdogHealthStatus,
  BotWatchdogTargetSnapshot,
} from "@t3tools/contracts";

// oxlint-disable-next-line t3code/no-em-dash-copy -- A dash is the conventional empty-value placeholder, not prose.
const EM_DASH = "—";

/** Compact token counts for the Router strip: `18.4k`, `200k`, `912`, or `—`. */
export function formatTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return EM_DASH;
  }
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) {
    const scaled = value / 1_000;
    const digits = scaled >= 100 ? 0 : 1;
    return `${trimTrailingZero(scaled.toFixed(digits))}k`;
  }
  const scaled = value / 1_000_000;
  const digits = scaled >= 100 ? 0 : 1;
  return `${trimTrailingZero(scaled.toFixed(digits))}M`;
}

function trimTrailingZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

/** `18.4k / 200k`, or `—` when the window is unknown. */
export function formatTokenUsage(
  used: number | null | undefined,
  total: number | null | undefined,
): string {
  if (total === null || total === undefined || total <= 0) {
    return used === null || used === undefined ? EM_DASH : formatTokenCount(used);
  }
  return `${formatTokenCount(used ?? 0)} / ${formatTokenCount(total)}`;
}

/** Clamped 0–100 share of a context window; unknown inputs read as 0. */
export function contextUsagePercent(
  used: number | null | undefined,
  total: number | null | undefined,
): number {
  if (used === null || used === undefined || total === null || total === undefined || total <= 0) {
    return 0;
  }
  const percent = (used / total) * 100;
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

export interface LaneContractSummary {
  readonly title: string | null;
  readonly branch: string | null;
  readonly goal: string | null;
  readonly userConstraints: string | null;
  readonly watchdogState: string | null;
}

const SECTION_HEADING = /^##\s+(.+?)\s*$/;
const BULLET_FIELD = /^[-*]\s+([^:]+):\s*(.*)$/;

function readSections(markdown: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = SECTION_HEADING.exec(line);
    if (heading !== null) {
      current = [];
      sections.set(heading[1]!.trim().toLowerCase(), current);
      continue;
    }
    current?.push(line);
  }
  return sections;
}

function sectionText(lines: readonly string[] | undefined): string | null {
  if (lines === undefined) return null;
  const body = lines.join("\n").trim();
  return body.length === 0 || body === "(none)" || body === "- (none)" ? null : body;
}

function bulletField(lines: readonly string[], field: string): string | null {
  const normalized = field.toLowerCase();
  for (const line of lines) {
    const match = BULLET_FIELD.exec(line);
    if (match === null) continue;
    if (match[1]!.trim().toLowerCase() !== normalized) continue;
    const value = match[2]!.trim();
    return value.length === 0 || value === "(none)" ? null : value;
  }
  return null;
}

/**
 * Reads the summary fields of a `lanes/<id>.md` contract without importing a Markdown parser:
 * the server writes `# Bot Lane`, a bullet preamble, then `## Goal` / `## User Constraints` /
 * `## Watchdog State` sections.
 */
export function parseLaneContract(content: string | null | undefined): LaneContractSummary {
  if (content === null || content === undefined) {
    return { title: null, branch: null, goal: null, userConstraints: null, watchdogState: null };
  }
  const heading = /^#\s+Bot Lane:\s*(.+?)\s*$/m.exec(content);
  const preamble = content.split(/^##\s+/m)[0] ?? "";
  const sections = readSections(content);
  return {
    title: heading?.[1]?.trim() || null,
    branch: bulletField(preamble.split(/\r?\n/), "Branch"),
    goal: sectionText(sections.get("goal")),
    userConstraints: sectionText(sections.get("user constraints")),
    watchdogState: sectionText(sections.get("watchdog state")),
  };
}

/** The Bot's own self-check target counts toward attention and open-circuit totals. */
export function withBotTarget(
  botTarget: BotWatchdogTargetSnapshot | null | undefined,
  targets: readonly BotWatchdogTargetSnapshot[],
): readonly BotWatchdogTargetSnapshot[] {
  return botTarget !== null && botTarget !== undefined ? [botTarget, ...targets] : targets;
}

const LEADING_LIST_MARKER = /^[-*]\s+/;

/**
 * First non-empty line of a contract section as a one-line preview. Markdown list markers are
 * dropped so `## Goal` written as `- Initial prompt: …` reads like a sentence, not a bullet.
 */
export function contractLinePreview(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  for (const line of value.split(/\r?\n/)) {
    const text = line.replace(LEADING_LIST_MARKER, "").trim();
    if (text.length > 0) return text;
  }
  return null;
}

export type WatchdogTone = "healthy" | "attention" | "danger" | "muted";

/** Health states collapse into four tones so the UI can paint one dot and one label each. */
export function watchdogTone(status: BotWatchdogHealthStatus | null | undefined): WatchdogTone {
  switch (status) {
    case "circuit_open":
    case "stalled":
      return "danger";
    case "degraded":
    case "awaiting_confirmation":
      return "attention";
    case "muted":
      return "muted";
    case "healthy":
    case "awaiting_input":
    default:
      return "healthy";
  }
}

/** Lower ranks draw attention first; the order is fixed so lists never reshuffle unexpectedly. */
export function watchdogHealthRank(status: BotWatchdogHealthStatus): number {
  switch (status) {
    case "circuit_open":
      return 0;
    case "awaiting_confirmation":
      return 1;
    case "stalled":
      return 2;
    case "degraded":
      return 3;
    case "awaiting_input":
      return 4;
    case "muted":
      return 5;
    case "healthy":
      return 6;
  }
}

export function formatRecoveryCount(recoveryCount: number, maxRecoveryAttempts: number): string {
  return `${recoveryCount}/${maxRecoveryAttempts}`;
}

/** The Bot itself first, then every target by urgency, then by title for a stable order. */
export function rankWatchdogTargets(
  targets: readonly BotWatchdogTargetSnapshot[],
): BotWatchdogTargetSnapshot[] {
  return [...targets].sort((left, right) => {
    if (left.targetKind !== right.targetKind) {
      if (left.targetKind === "bot_router") return -1;
      if (right.targetKind === "bot_router") return 1;
    }
    const rankDelta =
      watchdogHealthRank(left.healthStatus) - watchdogHealthRank(right.healthStatus);
    if (rankDelta !== 0) return rankDelta;
    return left.title.localeCompare(right.title);
  });
}

/** Count of targets that need a person: stalled, degraded, waiting for confirmation, or open. */
export function countWatchdogAttention(targets: readonly BotWatchdogTargetSnapshot[]): number {
  return targets.filter((target) => {
    const tone = watchdogTone(target.healthStatus);
    return tone === "danger" || tone === "attention";
  }).length;
}

export function countOpenCircuits(targets: readonly BotWatchdogTargetSnapshot[]): number {
  return targets.filter((target) => target.circuitState === "open").length;
}

function inboxItemRank(kind: BotRouterInboxItemKind): number {
  switch (kind) {
    case "watchdog_circuit_open":
      return 0;
    case "watchdog_confirmation":
      return 1;
    case "approval":
      return 2;
    case "user_input":
      return 3;
    case "milestone_ready":
      return 4;
    case "mention":
      return 5;
  }
}

/** Unresolved high-signal items, most urgent first; resolved items are dropped. */
export function rankInboxItems(items: readonly BotRouterInboxItem[]): BotRouterInboxItem[] {
  return items
    .filter((item) => item.resolvedAt === null)
    .sort((left, right) => {
      const rankDelta = inboxItemRank(left.kind) - inboxItemRank(right.kind);
      if (rankDelta !== 0) return rankDelta;
      return right.createdAt.localeCompare(left.createdAt);
    });
}
