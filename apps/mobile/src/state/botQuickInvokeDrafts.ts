import {
  BOT_QUICK_INVOKE_DRAFT_TTL_MS,
  clearBotQuickInvokeDraftEntry,
  EMPTY_BOT_QUICK_INVOKE_DRAFTS,
  migrateBotQuickInvokeDraftEntry,
  parseBotQuickInvokeDraftsJson,
  pruneBotQuickInvokeDrafts,
  serializeBotQuickInvokeDraftsJson,
  setBotQuickInvokeDraftEntry,
  type BotQuickInvokeDraftEntry,
  type BotQuickInvokeDraftMap,
} from "@t3tools/client-runtime/bot-quick-invoke-drafts";
import { useSyncExternalStore } from "react";

import { writeFileAtomically } from "../lib/atomic-file";
import { useDeadlinePassed } from "../lib/clock";

const BOT_QUICK_INVOKE_DRAFTS_FILE = "bot-quick-invoke-drafts.json";

interface BotQuickInvokeDraftsDiskAdapter {
  readonly read: () => Promise<string | null>;
  readonly write: (content: string) => Promise<void>;
  readonly remove: () => Promise<void>;
}

async function draftsFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, BOT_QUICK_INVOKE_DRAFTS_FILE);
}

const defaultDiskAdapter: BotQuickInvokeDraftsDiskAdapter = {
  read: async () => {
    const file = await draftsFile();
    return file.exists ? file.text() : null;
  },
  write: async (content) => {
    await writeFileAtomically(await draftsFile(), content);
  },
  remove: async () => {
    const file = await draftsFile();
    if (file.exists) file.delete();
  },
};

let diskAdapter: BotQuickInvokeDraftsDiskAdapter = defaultDiskAdapter;
let draftsState: BotQuickInvokeDraftMap = EMPTY_BOT_QUICK_INVOKE_DRAFTS;
let hydrated = false;
let hydrationPromise: Promise<void> | null = null;
let writeQueue: Promise<void> = Promise.resolve();
// Keys mutated in memory before disk hydration finishes win over stale disk entries and defer disk writes.
const dirtyKeysBeforeHydration = new Set<string>();
const pendingMigrationsBeforeHydration: Array<readonly [fromKey: string, toKey: string]> = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function enqueuePersist(snapshot: BotQuickInvokeDraftMap): void {
  const activeDisk = diskAdapter;
  const next = writeQueue.then(async () => {
    if (Object.keys(snapshot).length === 0) {
      await activeDisk.remove();
      return;
    }
    await activeDisk.write(serializeBotQuickInvokeDraftsJson(snapshot));
  });
  writeQueue = next.catch(() => undefined);
}

function ensureHydrated(): Promise<void> {
  if (hydrationPromise !== null) return hydrationPromise;
  const activeDisk = diskAdapter;
  hydrationPromise = (async () => {
    try {
      const raw = await activeDisk.read();
      const nowMs = Date.now();
      const parsed = parseBotQuickInvokeDraftsJson(raw, nowMs);
      hydrated = true;

      const mergedMutable: Record<string, BotQuickInvokeDraftEntry> = { ...parsed.drafts };
      const hadDirty = dirtyKeysBeforeHydration.size > 0;
      for (const key of dirtyKeysBeforeHydration) {
        if (Object.hasOwn(draftsState, key)) {
          mergedMutable[key] = draftsState[key]!;
        } else {
          delete mergedMutable[key];
        }
      }
      dirtyKeysBeforeHydration.clear();
      let merged = pruneBotQuickInvokeDrafts(mergedMutable, nowMs);
      let migrated = false;
      for (const [fromKey, toKey] of pendingMigrationsBeforeHydration) {
        const next = migrateBotQuickInvokeDraftEntry(merged, fromKey, toKey, nowMs);
        if (next !== merged) {
          merged = next;
          migrated = true;
        }
      }
      pendingMigrationsBeforeHydration.length = 0;
      const changed = merged !== draftsState;
      draftsState = merged;
      if (parsed.hadDroppedEntries || hadDirty || migrated) {
        enqueuePersist(draftsState);
      }
      if (changed) emit();
    } catch {
      hydrated = true;
      const hadDirty = dirtyKeysBeforeHydration.size > 0;
      dirtyKeysBeforeHydration.clear();
      pendingMigrationsBeforeHydration.length = 0;
      if (hadDirty) {
        enqueuePersist(draftsState);
      }
    }
  })();
  return hydrationPromise;
}

function getSnapshot(): BotQuickInvokeDraftMap {
  return draftsState;
}

function subscribe(listener: () => void): () => void {
  void ensureHydrated();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function pruneExpiredBotQuickInvokeDrafts(nowMs: number = Date.now()): void {
  void ensureHydrated();
  const pruned = pruneBotQuickInvokeDrafts(draftsState, nowMs);
  if (pruned === draftsState) return;
  draftsState = pruned;
  if (hydrated) enqueuePersist(draftsState);
  emit();
}

export function setBotQuickInvokeDraft(
  draftKey: string,
  text: string,
  nowMs: number = Date.now(),
): void {
  void ensureHydrated();
  if (!hydrated) dirtyKeysBeforeHydration.add(draftKey);
  const next = setBotQuickInvokeDraftEntry(draftsState, draftKey, text, nowMs);
  if (next === draftsState) return;
  draftsState = next;
  if (hydrated) enqueuePersist(draftsState);
  emit();
}

export function clearBotQuickInvokeDraft(draftKey: string, nowMs: number = Date.now()): void {
  void ensureHydrated();
  if (!hydrated) dirtyKeysBeforeHydration.add(draftKey);
  const next = clearBotQuickInvokeDraftEntry(draftsState, draftKey, nowMs);
  if (next === draftsState) return;
  draftsState = next;
  if (hydrated) enqueuePersist(draftsState);
  emit();
}

export function migrateBotQuickInvokeDraft(
  fromKey: string,
  toKey: string,
  nowMs: number = Date.now(),
): void {
  if (fromKey === toKey) return;
  void ensureHydrated();
  if (!hydrated) {
    pendingMigrationsBeforeHydration.push([fromKey, toKey]);
  }
  const next = migrateBotQuickInvokeDraftEntry(draftsState, fromKey, toKey, nowMs);
  if (next === draftsState) return;
  if (!hydrated) {
    dirtyKeysBeforeHydration.add(fromKey);
    dirtyKeysBeforeHydration.add(toKey);
  }
  draftsState = next;
  if (hydrated) enqueuePersist(draftsState);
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

export function resetBotQuickInvokeDraftStoreForTest(options?: {
  readonly hydrated?: boolean | undefined;
  readonly disk?: BotQuickInvokeDraftsDiskAdapter | undefined;
}): void {
  diskAdapter = options?.disk ?? defaultDiskAdapter;
  draftsState = EMPTY_BOT_QUICK_INVOKE_DRAFTS;
  hydrated = options?.hydrated ?? true;
  hydrationPromise = hydrated ? Promise.resolve() : null;
  writeQueue = Promise.resolve();
  dirtyKeysBeforeHydration.clear();
  pendingMigrationsBeforeHydration.length = 0;
  emit();
}

export async function flushBotQuickInvokeDraftStoreForTest(): Promise<void> {
  if (hydrationPromise !== null) await hydrationPromise;
  await writeQueue;
}
