import { useAtomValue } from "@effect/atom-react";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import type {
  EnvironmentThreadOutline,
  EnvironmentThreadStructure,
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/models";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import type { OrchestrationV2ThreadProjection, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentThreadDetails } from "./threads";
import { useThreadSelection } from "./use-thread-selection";

const EMPTY_THREAD_STRUCTURE_ATOM = Atom.make<EnvironmentThreadStructure | null>(null).pipe(
  Atom.withLabel("mobile-thread-structure:empty"),
);
const EMPTY_THREAD_OUTLINE_ATOM = Atom.make<EnvironmentThreadOutline | null>(null).pipe(
  Atom.withLabel("mobile-thread-outline:empty"),
);
const EMPTY_THREAD_STATUS_ATOM = Atom.make<EnvironmentThreadState["status"]>(
  EMPTY_ENVIRONMENT_THREAD_STATE.status,
).pipe(Atom.withLabel("mobile-thread-status:empty"));
const EMPTY_THREAD_ERROR_ATOM = Atom.make<EnvironmentThreadState["error"]>(
  EMPTY_ENVIRONMENT_THREAD_STATE.error,
).pipe(Atom.withLabel("mobile-thread-error:empty"));
const EMPTY_THREAD_HISTORY_ATOM = Atom.make<EnvironmentThreadState["history"]>(
  EMPTY_ENVIRONMENT_THREAD_STATE.history,
).pipe(Atom.withLabel("mobile-thread-history:empty"));
const EMPTY_ASSISTANT_MESSAGE_TEXT_ATOM = Atom.make<string | null>(null).pipe(
  Atom.withLabel("mobile-thread-assistant-message-text:empty"),
);
const EMPTY_VISIBLE_TURN_ITEMS_ATOM = Atom.make<
  OrchestrationV2ThreadProjection["visibleTurnItems"]
>(Object.freeze([])).pipe(Atom.withLabel("mobile-thread-visible-turn-items:empty"));
const EMPTY_QUIET_VISIBLE_TURN_ITEMS: ReadonlyArray<ThreadStructureVisibleTurnItem> = Object.freeze(
  [],
);
const EMPTY_VALUE_ATOM = Atom.make(null).pipe(Atom.withLabel("mobile-thread-value:empty"));
const EMPTY_QUIET_VISIBLE_TURN_ITEMS_ATOM = Atom.make(EMPTY_QUIET_VISIBLE_TURN_ITEMS).pipe(
  Atom.withLabel("mobile-thread-quiet-visible-turn-items:empty"),
);

/** Keeps its value through streamed text and structural updates until sync status changes. */
export function useSelectedThreadDetailStatus(): EnvironmentThreadState["status"] {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_THREAD_STATUS_ATOM
      : environmentThreadDetails.statusAtom(selectedThreadDetailRef),
  );
}

/** Keeps its value through streamed text and structural updates while preserving Option identity. */
export function useSelectedThreadDetailError(): EnvironmentThreadState["error"] {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_THREAD_ERROR_ATOM
      : environmentThreadDetails.errorOptionAtom(selectedThreadDetailRef),
  );
}

/** Keeps its value through streamed text and structural updates until history paging changes. */
export function useSelectedThreadDetailHistory(): EnvironmentThreadState["history"] {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_THREAD_HISTORY_ATOM
      : environmentThreadDetails.historyAtom(selectedThreadDetailRef),
  );
}

/** Live text of a streaming assistant message; non-streaming rows pass null to skip subscribing. */
export function useAssistantMessageText(
  ref: ScopedThreadRef | null,
  itemId: string | undefined,
): string | null {
  return useAtomValue(
    ref === null || itemId === undefined
      ? EMPTY_ASSISTANT_MESSAGE_TEXT_ATOM
      : environmentThreadDetails.assistantMessageTextAtom(ref, itemId),
  );
}

/** Keeps its value through streamed text; runs, sessions, and item status still update. */
export function useQuietThreadStructure(
  ref: ScopedThreadRef | null,
): EnvironmentThreadStructure | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_STRUCTURE_ATOM : environmentThreadDetails.quietThreadAtom(ref),
  );
}

/** The structure without rows and nodes, held through tool starts and finishes; see ThreadOutline. */
export function useThreadOutline(ref: ScopedThreadRef | null): EnvironmentThreadOutline | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_OUTLINE_ATOM : environmentThreadDetails.threadOutlineAtom(ref),
  );
}

/** One value of the structure, held while equal. `select` must keep its identity between renders. */
export function useThreadStructureValue<A>(
  ref: ScopedThreadRef | null,
  select: (structure: ThreadStructure | null) => A,
): A {
  const value = useAtomValue<A | null>(
    ref === null ? EMPTY_VALUE_ATOM : environmentThreadDetails.structureValueAtom(ref, select),
  );
  return ref === null ? select(null) : (value as A);
}

/** As `useThreadStructureValue`, over the rows `useQuietVisibleTurnItems` returns. */
export function useQuietVisibleTurnItemsValue<A>(
  ref: ScopedThreadRef | null,
  select: (rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) => A,
): A {
  const value = useAtomValue<A | null>(
    ref === null
      ? EMPTY_VALUE_ATOM
      : environmentThreadDetails.quietVisibleTurnItemsValueAtom(ref, select),
  );
  return ref === null ? select(EMPTY_QUIET_VISIBLE_TURN_ITEMS) : (value as A);
}

/** Keeps its value through streamed assistant text and reasoning deltas. */
export function useQuietVisibleTurnItems(
  ref: ScopedThreadRef | null,
): ReadonlyArray<ThreadStructureVisibleTurnItem> {
  return useAtomValue(
    ref === null
      ? EMPTY_QUIET_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.quietVisibleTurnItemsAtom(ref),
  );
}

/**
 * Keeps its value through streamed assistant and reasoning text; each streaming row reads
 * `assistantMessageTextAtom` or `reasoningTextAtom` directly.
 */
export function useTimelineVisibleTurnItems(
  ref: ScopedThreadRef | null,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  return useAtomValue(
    ref === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.timelineVisibleTurnItemsAtom(ref),
  );
}

const EMPTY_WORKTREE_PATH_ATOM = Atom.make<string | null>(null);
const EMPTY_PENDING_REQUESTS_ATOM = Atom.make<PendingThreadRequests | null>(null);

export function useThreadWorktreePath(ref: ScopedThreadRef | null) {
  return useAtomValue(
    ref === null ? EMPTY_WORKTREE_PATH_ATOM : environmentThreadDetails.worktreePathAtom(ref),
  );
}

export function useSelectedThreadWorktreePath() {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadWorktreePath(selectedThreadDetailRef);
}

export function useSelectedThreadPendingRequests() {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useAtomValue(
    selectedThreadDetailRef === null
      ? EMPTY_PENDING_REQUESTS_ATOM
      : environmentThreadDetails.pendingRequestsAtom(selectedThreadDetailRef),
  );
}
