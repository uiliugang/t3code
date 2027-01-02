import { useSyncExternalStore } from "react";

import { pruneExpiredBotQuickInvokeDrafts } from "./botQuickInvokeDraftStore";

export type BotAmbientTab = "decisions" | "active" | "todos";

interface BotAmbientState {
  readonly open: boolean;
  readonly activeTab: BotAmbientTab;
}

let state: BotAmbientState = {
  open: false,
  activeTab: "decisions",
};

const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): BotAmbientState {
  return state;
}

function openBotAmbientSheet(options?: { readonly tab?: BotAmbientTab | undefined }): void {
  pruneExpiredBotQuickInvokeDrafts();
  state = {
    ...state,
    open: true,
    ...(options?.tab !== undefined ? { activeTab: options.tab } : {}),
  };
  emit();
}

export function closeBotAmbientSheet(): void {
  if (!state.open) return;
  state = { ...state, open: false };
  emit();
}

export function toggleBotAmbientSheet(options?: {
  readonly tab?: BotAmbientTab | undefined;
}): void {
  if (state.open) {
    closeBotAmbientSheet();
    return;
  }
  openBotAmbientSheet(options);
}

export function setBotAmbientTab(tab: BotAmbientTab): void {
  if (state.activeTab === tab) return;
  state = { ...state, activeTab: tab };
  emit();
}

export function useBotAmbientState(): BotAmbientState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
