import type { BotRouterInboxItem } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";
import { useSyncExternalStore } from "react";

import type { BotIndicatorState } from "../../lib/bot";

export type BotPetVisualState =
  | "offline"
  | "stuck"
  | "attention"
  | "working"
  | "idle"
  | "celebrate";

export type BotPetAppearance = "pixel_cat" | "icon";

const STORAGE_KEY = "t3code:bot-pet-appearance";
const APPROVAL_PREVIEW_TRUNCATION_THRESHOLD = 1580;

const listeners = new Set<() => void>();

function readAppearance(): BotPetAppearance {
  if (typeof window === "undefined") return "pixel_cat";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === "icon" ? "icon" : "pixel_cat";
  } catch {
    return "pixel_cat";
  }
}

function subscribeAppearance(listener: () => void): () => void {
  listeners.add(listener);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) listener();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

export function setBotPetAppearance(next: BotPetAppearance): void {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }
  for (const listener of listeners) listener();
}

export function useBotPetAppearance(): BotPetAppearance {
  return useSyncExternalStore(subscribeAppearance, readAppearance, () => "pixel_cat");
}

/**
 * Single source of truth for Bot pet state:
 * `offline -> stuck -> attention -> celebrate -> working -> idle`.
 * Celebrate is transient and immediately yields to real blockers or offline states.
 */
export function deriveBotPetVisualState(input: {
  readonly online?: boolean;
  readonly stuck?: boolean;
  readonly pendingCount?: number;
  readonly working?: boolean;
  readonly celebrating?: boolean;
}): BotPetVisualState {
  if (input.online === false) return "offline";
  if (input.stuck === true) return "stuck";
  if ((input.pendingCount ?? 0) > 0) return "attention";
  if (input.celebrating === true) return "celebrate";
  if (input.working === true) return "working";
  return "idle";
}

export function indicatorToPetVisualState(status: BotIndicatorState): BotPetVisualState {
  switch (status) {
    case "attention":
      return "attention";
    case "working":
      return "working";
    case "idle":
      return "idle";
  }
}

/**
 * Router approval previews cap commands around 1600 chars; prevent blind approval when a prompt
 * appears truncated or when live response capability is unavailable.
 */
export function isBotApprovalPreviewTruncated(item: BotRouterInboxItem): boolean {
  if (item.kind !== "approval") return false;
  const prompt = item.approval?.prompt?.trim() ?? "";
  if (prompt.length >= APPROVAL_PREVIEW_TRUNCATION_THRESHOLD) return true;
  return prompt.length >= 1200 && (prompt.endsWith("…") || prompt.endsWith("..."));
}

export function botDecisionQuestionMsg(item: BotRouterInboxItem): string | Msg {
  switch (item.kind) {
    case "approval":
      return isBotApprovalPreviewTruncated(item)
        ? msg`Command preview is truncated. Inspect the full command in the thread.`
        : msg`Allow this command to run?`;
    case "user_input":
      return msg`Answer this agent question to continue`;
    case "watchdog_circuit_open":
      return msg`Automatic retries paused. Resume and retry?`;
    case "watchdog_confirmation":
      return msg`Confirm recovery for this stalled thread?`;
    case "triage_proposal":
      return msg`Start a supervised thread for this newly assigned issue?`;
    case "delivery_attention":
      return item.delivery?.reason === "delivery_exception" ||
        item.delivery?.reason === "sync_error"
        ? msg`Delivery needs your attention before finishing`
        : msg`Review and confirm this delivery scope?`;
    case "issue_create_confirm":
      return msg`Confirm creating this issue?`;
    case "lane_attention":
      return msg`Supervision flagged an item for your review`;
    case "milestone_ready":
      return msg`Milestone ready for review`;
    case "mention":
      return msg`New mention in this thread`;
  }
}
