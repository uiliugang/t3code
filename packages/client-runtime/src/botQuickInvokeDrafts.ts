import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { scopedThreadKey } from "./environment/scoped.ts";

export const BOT_QUICK_INVOKE_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const BOT_QUICK_INVOKE_DRAFT_MAX_ENTRIES = 100;

export interface BotQuickInvokeDraftEntry {
  readonly text: string;
  readonly updatedAt: number;
}

export type BotQuickInvokeDraftMap = Readonly<Record<string, BotQuickInvokeDraftEntry>>;

export const EMPTY_BOT_QUICK_INVOKE_DRAFTS: BotQuickInvokeDraftMap = Object.freeze({});

export interface BotQuickInvokeDraftKeyInput {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly draftId?: string | null | undefined;
}

export function botQuickInvokeDraftKey(input: BotQuickInvokeDraftKeyInput): string {
  if (input.environmentId != null && input.threadId != null) {
    return `thread:${scopedThreadKey({
      environmentId: input.environmentId,
      threadId: input.threadId,
    })}`;
  }
  if (input.draftId != null && input.draftId.length > 0) {
    return `draft:${input.draftId}`;
  }
  if (input.environmentId != null) {
    return `env:${input.environmentId}`;
  }
  return "global";
}

function isValidEntry(
  entry: unknown,
  nowMs: number,
  ttlMs: number,
): entry is BotQuickInvokeDraftEntry {
  if (typeof entry !== "object" || entry === null) return false;
  const candidate = entry as { readonly text?: unknown; readonly updatedAt?: unknown };
  if (typeof candidate.text !== "string" || candidate.text.length === 0) return false;
  if (typeof candidate.updatedAt !== "number" || !Number.isFinite(candidate.updatedAt)) {
    return false;
  }
  return nowMs - candidate.updatedAt < ttlMs;
}

export function pruneBotQuickInvokeDrafts(
  drafts: BotQuickInvokeDraftMap,
  nowMs: number,
  ttlMs: number = BOT_QUICK_INVOKE_DRAFT_TTL_MS,
  maxEntries: number = BOT_QUICK_INVOKE_DRAFT_MAX_ENTRIES,
): BotQuickInvokeDraftMap {
  const keys = Object.keys(drafts);
  if (keys.length === 0) return drafts;

  const validEntries: Array<readonly [string, BotQuickInvokeDraftEntry]> = [];
  let changed = false;
  for (const key of keys) {
    const entry = drafts[key];
    if (isValidEntry(entry, nowMs, ttlMs)) {
      validEntries.push([key, entry]);
    } else {
      changed = true;
    }
  }

  if (validEntries.length > maxEntries) {
    changed = true;
    validEntries.sort((left, right) => right[1].updatedAt - left[1].updatedAt);
    validEntries.length = maxEntries;
  }

  if (!changed) return drafts;
  if (validEntries.length === 0) return EMPTY_BOT_QUICK_INVOKE_DRAFTS;

  const next: Record<string, BotQuickInvokeDraftEntry> = {};
  for (const [key, entry] of validEntries) {
    next[key] = entry;
  }
  return next;
}

export function getBotQuickInvokeDraft(
  drafts: BotQuickInvokeDraftMap,
  key: string,
  nowMs: number,
  ttlMs: number = BOT_QUICK_INVOKE_DRAFT_TTL_MS,
): string {
  if (!Object.hasOwn(drafts, key)) return "";
  const entry = drafts[key];
  if (!isValidEntry(entry, nowMs, ttlMs)) return "";
  return entry.text;
}

export function setBotQuickInvokeDraftEntry(
  drafts: BotQuickInvokeDraftMap,
  key: string,
  text: string,
  nowMs: number,
  ttlMs: number = BOT_QUICK_INVOKE_DRAFT_TTL_MS,
  maxEntries: number = BOT_QUICK_INVOKE_DRAFT_MAX_ENTRIES,
): BotQuickInvokeDraftMap {
  const pruned = pruneBotQuickInvokeDrafts(drafts, nowMs, ttlMs, maxEntries);
  if (text.length === 0) {
    if (!Object.hasOwn(pruned, key)) return pruned;
    const { [key]: _removed, ...rest } = pruned;
    return Object.keys(rest).length === 0 ? EMPTY_BOT_QUICK_INVOKE_DRAFTS : rest;
  }
  const existing = Object.hasOwn(pruned, key) ? pruned[key] : undefined;
  if (existing !== undefined && existing.text === text && existing.updatedAt === nowMs) {
    return pruned;
  }
  return pruneBotQuickInvokeDrafts(
    { ...pruned, [key]: { text, updatedAt: nowMs } },
    nowMs,
    ttlMs,
    maxEntries,
  );
}

export function clearBotQuickInvokeDraftEntry(
  drafts: BotQuickInvokeDraftMap,
  key: string,
  nowMs: number,
  ttlMs: number = BOT_QUICK_INVOKE_DRAFT_TTL_MS,
  maxEntries: number = BOT_QUICK_INVOKE_DRAFT_MAX_ENTRIES,
): BotQuickInvokeDraftMap {
  return setBotQuickInvokeDraftEntry(drafts, key, "", nowMs, ttlMs, maxEntries);
}

export function migrateBotQuickInvokeDraftEntry(
  drafts: BotQuickInvokeDraftMap,
  fromKey: string,
  toKey: string,
  nowMs: number,
  ttlMs: number = BOT_QUICK_INVOKE_DRAFT_TTL_MS,
  maxEntries: number = BOT_QUICK_INVOKE_DRAFT_MAX_ENTRIES,
): BotQuickInvokeDraftMap {
  if (fromKey === toKey) return drafts;
  const pruned = pruneBotQuickInvokeDrafts(drafts, nowMs, ttlMs, maxEntries);
  const source = Object.hasOwn(pruned, fromKey) ? pruned[fromKey] : undefined;
  if (source === undefined || Object.hasOwn(pruned, toKey)) return pruned;
  const { [fromKey]: _removed, ...rest } = pruned;
  return pruneBotQuickInvokeDrafts({ ...rest, [toKey]: source }, nowMs, ttlMs, maxEntries);
}

export function parseBotQuickInvokeDraftsJson(
  raw: string | null,
  nowMs: number,
  ttlMs: number = BOT_QUICK_INVOKE_DRAFT_TTL_MS,
  maxEntries: number = BOT_QUICK_INVOKE_DRAFT_MAX_ENTRIES,
): { readonly drafts: BotQuickInvokeDraftMap; readonly hadDroppedEntries: boolean } {
  if (raw === null || raw.trim().length === 0) {
    return { drafts: EMPTY_BOT_QUICK_INVOKE_DRAFTS, hadDroppedEntries: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { drafts: EMPTY_BOT_QUICK_INVOKE_DRAFTS, hadDroppedEntries: true };
    }
    const record = parsed as Record<string, unknown>;
    const rawKeys = Object.keys(record);
    const drafts = pruneBotQuickInvokeDrafts(
      record as BotQuickInvokeDraftMap,
      nowMs,
      ttlMs,
      maxEntries,
    );
    const keptKeys = Object.keys(drafts);
    return {
      drafts,
      hadDroppedEntries: keptKeys.length !== rawKeys.length,
    };
  } catch {
    return { drafts: EMPTY_BOT_QUICK_INVOKE_DRAFTS, hadDroppedEntries: true };
  }
}

export function serializeBotQuickInvokeDraftsJson(drafts: BotQuickInvokeDraftMap): string {
  return JSON.stringify(drafts);
}
