import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { mobilePreferencesAtom } from "./preferences";

let actionableFilterActive = false;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getMobileActionableFilterActive(): boolean {
  return actionableFilterActive;
}

export function setMobileActionableFilterActive(active: boolean): void {
  if (actionableFilterActive === active) return;
  actionableFilterActive = active;
  notify();
}

export function toggleMobileActionableFilter(): boolean {
  actionableFilterActive = !actionableFilterActive;
  notify();
  return actionableFilterActive;
}

export function useMobileActionableFilterActive(): boolean {
  return useSyncExternalStore(
    subscribe,
    getMobileActionableFilterActive,
    getMobileActionableFilterActive,
  );
}

export function useMobileSidebarTriageEnabled(): boolean {
  return useAtomValue(
    mobilePreferencesAtom,
    (result) => AsyncResult.isSuccess(result) && result.value.sidebarTriageEnabled === true,
  );
}
