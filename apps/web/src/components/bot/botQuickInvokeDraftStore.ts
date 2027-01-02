import {
  BOT_QUICK_INVOKE_DRAFT_TTL_MS,
  clearBotQuickInvokeDraftEntry,
  EMPTY_BOT_QUICK_INVOKE_DRAFTS,
  parseBotQuickInvokeDraftsJson,
  pruneBotQuickInvokeDrafts,
  serializeBotQuickInvokeDraftsJson,
  setBotQuickInvokeDraftEntry,
  type BotQuickInvokeDraftMap,
} from "@t3tools/client-runtime/bot-quick-invoke-drafts";
import { useSyncExternalStore } from "react";

import { relayStorageKey } from "../../cloud/personalRelay";
import { useDeadlinePassed } from "../../hooks/useDeadline";

export const BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY = relayStorageKey(
  "t3code:bot-quick-invoke-drafts:v1",
);

let draftsState: BotQuickInvokeDraftMap = EMPTY_BOT_QUICK_INVOKE_DRAFTS;
let initialized = false;
let hasUnpersistedDrops = false;
let storageListening = false;
let storageReadUnavailable = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function readRawStorage():
  | { readonly ok: true; readonly raw: string | null }
  | { readonly ok: false } {
  if (typeof window === "undefined" || storageReadUnavailable) return { ok: false };
  try {
    return { ok: true, raw: window.localStorage.getItem(BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY) };
  } catch {
    storageReadUnavailable = true;
    return { ok: false };
  }
}

function writeRawStorage(next: BotQuickInvokeDraftMap): void {
  if (typeof window === "undefined" || storageReadUnavailable) return;
  try {
    if (Object.keys(next).length === 0) {
      window.localStorage.removeItem(BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(
      BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY,
      serializeBotQuickInvokeDraftsJson(next),
    );
  } catch {
    // Ignore transient quota errors without locking out later shorter writes or clear/removeItem.
  }
}

function ensureInitialized(nowMs: number, persistIfDropped: boolean): void {
  if (initialized) return;
  initialized = true;
  const result = readRawStorage();
  if (!result.ok) return;
  const parsed = parseBotQuickInvokeDraftsJson(result.raw, nowMs);
  draftsState = parsed.drafts;
  if (parsed.hadDroppedEntries) {
    if (persistIfDropped) {
      writeRawStorage(draftsState);
      hasUnpersistedDrops = false;
    } else {
      hasUnpersistedDrops = true;
    }
  }
}

function ensureStorageListener(): void {
  if (storageListening || typeof window === "undefined") return;
  storageListening = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== BOT_QUICK_INVOKE_DRAFTS_STORAGE_KEY && event.key !== null) return;
    storageReadUnavailable = false;
    initialized = false;
    hasUnpersistedDrops = false;
    ensureInitialized(Date.now(), false);
    emit();
  });
}

function getSnapshot(): BotQuickInvokeDraftMap {
  if (!initialized) ensureInitialized(Date.now(), false);
  return draftsState;
}

function subscribe(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function pruneExpiredBotQuickInvokeDrafts(nowMs: number = Date.now()): void {
  ensureInitialized(nowMs, true);
  const pruned = pruneBotQuickInvokeDrafts(draftsState, nowMs);
  if (pruned === draftsState) {
    if (hasUnpersistedDrops) {
      writeRawStorage(draftsState);
      hasUnpersistedDrops = false;
    }
    return;
  }
  draftsState = pruned;
  hasUnpersistedDrops = false;
  writeRawStorage(draftsState);
  emit();
}

export function setBotQuickInvokeDraft(
  draftKey: string,
  text: string,
  nowMs: number = Date.now(),
): void {
  ensureInitialized(nowMs, false);
  const next = setBotQuickInvokeDraftEntry(draftsState, draftKey, text, nowMs);
  if (next === draftsState) return;
  draftsState = next;
  hasUnpersistedDrops = false;
  writeRawStorage(draftsState);
  emit();
}

export function clearBotQuickInvokeDraft(draftKey: string, nowMs: number = Date.now()): void {
  ensureInitialized(nowMs, false);
  const next = clearBotQuickInvokeDraftEntry(draftsState, draftKey, nowMs);
  if (next === draftsState) return;
  draftsState = next;
  hasUnpersistedDrops = false;
  writeRawStorage(draftsState);
  emit();
}

export function useBotQuickInvokeDraft(draftKey: string): string {
  const drafts = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_BOT_QUICK_INVOKE_DRAFTS);
  const entry = Object.hasOwn(drafts, draftKey) ? drafts[draftKey] : undefined;
  const expired = useDeadlinePassed(
    entry !== undefined ? entry.updatedAt + BOT_QUICK_INVOKE_DRAFT_TTL_MS : null,
  );
  if (entry === undefined || expired) return "";
  return entry.text;
}

export function resetBotQuickInvokeDraftStoreForTest(): void {
  draftsState = EMPTY_BOT_QUICK_INVOKE_DRAFTS;
  initialized = false;
  hasUnpersistedDrops = false;
  storageReadUnavailable = false;
  emit();
}
