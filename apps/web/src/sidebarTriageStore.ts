import { useSyncExternalStore } from "react";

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

function getSidebarActionableFilterActive(): boolean {
  return actionableFilterActive;
}

export function setSidebarActionableFilterActive(active: boolean): void {
  if (actionableFilterActive === active) return;
  actionableFilterActive = active;
  notify();
}

export function toggleSidebarActionableFilter(): boolean {
  actionableFilterActive = !actionableFilterActive;
  notify();
  return actionableFilterActive;
}

export function useSidebarActionableFilterActive(): boolean {
  return useSyncExternalStore(
    subscribe,
    getSidebarActionableFilterActive,
    getSidebarActionableFilterActive,
  );
}

type JumpNextActionableHandler = () => boolean;
let jumpNextActionableHandler: JumpNextActionableHandler | null = null;

export function registerJumpToNextActionableThread(handler: JumpNextActionableHandler): () => void {
  jumpNextActionableHandler = handler;
  return () => {
    if (jumpNextActionableHandler === handler) {
      jumpNextActionableHandler = null;
    }
  };
}

export function jumpToNextActionableThread(): boolean {
  return jumpNextActionableHandler?.() ?? false;
}
