import { useSyncExternalStore } from "react";

/** This window's thread visits, most recent first. Lives in memory only. */
let visits: readonly string[] = [];
const visitListeners = new Set<() => void>();

export function readThreadVisits(): readonly string[] {
  return visits;
}

export function recordThreadVisit(threadKey: string): void {
  if (visits[0] === threadKey) return;
  visits = [threadKey, ...visits.filter((key) => key !== threadKey)];
  for (const listener of visitListeners) listener();
}

function subscribeToThreadVisits(listener: () => void): () => void {
  visitListeners.add(listener);
  return () => visitListeners.delete(listener);
}

/** Returns the non-draft thread visited immediately before `activeThreadKey` in this window. */
export function resolvePreviousVisitedThreadKey(
  threadVisits: readonly string[],
  activeThreadKey: string | null,
): string | null {
  if (activeThreadKey === null) return null;
  const activeIndex = threadVisits.indexOf(activeThreadKey);
  if (activeIndex !== -1) {
    for (let index = activeIndex + 1; index < threadVisits.length; index += 1) {
      const key = threadVisits[index]!;
      if (!key.startsWith(":draft:")) return key;
    }
    return null;
  }
  for (const key of threadVisits) {
    if (!key.startsWith(":draft:")) return key;
  }
  return null;
}

const noopSubscribe = () => () => {};

/** Subscribes only when enabled and returns the resolved primitive so unchanged visits bail out. */
export function usePreviousVisitedThreadKey(
  enabled: boolean,
  activeThreadKey: string | null,
): string | null {
  return useSyncExternalStore(
    enabled ? subscribeToThreadVisits : noopSubscribe,
    () => (enabled ? resolvePreviousVisitedThreadKey(readThreadVisits(), activeThreadKey) : null),
    () => null,
  );
}

let switcherOpen = false;
const switcherOpenListeners = new Set<() => void>();

export function isRecentThreadSwitcherOpen(): boolean {
  return switcherOpen;
}

export function setRecentThreadSwitcherOpen(open: boolean): void {
  if (open === switcherOpen) return;
  switcherOpen = open;
  for (const listener of switcherOpenListeners) listener();
}

export function subscribeToRecentThreadSwitcherOpen(listener: () => void): () => void {
  switcherOpenListeners.add(listener);
  return () => switcherOpenListeners.delete(listener);
}
