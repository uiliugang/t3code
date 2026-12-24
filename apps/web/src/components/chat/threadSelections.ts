import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import type {
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/shell";
import {
  deriveLatestThreadRun,
  deriveProviderSubagentStatus,
  deriveResumableRunId,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadStructureRuntime,
  type ProviderDrivers,
} from "@t3tools/client-runtime/state/thread-execution";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { stopRequestedRunIds } from "@t3tools/client-runtime/state/thread-workflows";
import { isCompleteTurnItemRow } from "@t3tools/client-runtime/state/threads";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import { deriveThreadPendingBackgroundTasks, hasThreadStartCheckpoint } from "../ChatView.logic";

// ChatView reads these through useThreadStructureValue and useQuietThreadVisibleTurnItemsValue,
// which hold each result while it is equal. A tool call's start and finish replace rows and
// nodes, so reading the rows themselves would render the whole chat screen for each one.

type Rows = ReadonlyArray<ThreadStructureVisibleTurnItem>;

function deriveRunState(structure: ThreadStructure | null, providers: ProviderDrivers | undefined) {
  if (structure === null) return null;
  const runtime = deriveThreadStructureRuntime(structure);
  return {
    latestRun: deriveLatestThreadRun(structure),
    activityRun: deriveThreadActivityRun(structure, providers),
    runtime,
    runlessWorkStartedAt: deriveRunlessWorkStartedAt(structure),
    providerSubagentStatus: deriveProviderSubagentStatus(structure),
    resumableRunId: deriveResumableRunId(structure, runtime),
  };
}

const runStateSelectors = new WeakMap<
  ProviderDrivers,
  (structure: ThreadStructure | null) => ReturnType<typeof deriveRunState>
>();
const shellLessRunState = (structure: ThreadStructure | null) =>
  deriveRunState(structure, undefined);

export function runStateSelector(providers: ProviderDrivers | undefined) {
  if (providers === undefined) return shellLessRunState;
  let selector = runStateSelectors.get(providers);
  if (selector === undefined) {
    selector = (structure) => deriveRunState(structure, providers);
    runStateSelectors.set(providers, selector);
  }
  return selector;
}

export function selectRowCounts(structure: ThreadStructure | null) {
  return structure === null
    ? null
    : {
        itemCount: structure.turnItems.length,
        visibleItemCount: structure.visibleTurnItems.length,
      };
}

export function selectPendingRequests(structure: ThreadStructure | null) {
  return structure === null ? null : derivePendingThreadRequests(structure);
}

export function selectStopRequestedRunIds(structure: ThreadStructure | null) {
  return stopRequestedRunIds(structure);
}

export function selectPendingBackgroundTasks(structure: ThreadStructure | null) {
  return deriveThreadPendingBackgroundTasks(structure);
}

export function selectRetryableWorkspacePreparationRunIds(structure: ThreadStructure | null) {
  return structure === null
    ? ""
    : [...workspacePreparationRetryRunIds(structure.runs, structure.turnItems)].join("\n");
}

/**
 * What the pending handoff reads: the runs, whether any row is loaded (one kept row stands for
 * that), and user messages of scheduled tasks, which it looks for only under an unstarted fresh run.
 */
export function selectPendingHandoffSource(structure: ThreadStructure | null) {
  if (structure === null) return null;
  const latest = structure.runs.findLast((run) => run.status !== "rolled_back");
  const scheduled =
    latest?.freshContext === true && latest.startedAt === null
      ? structure.visibleTurnItems.filter(
          ({ item }) => item.type === "user_message" && item.scheduledTaskId !== undefined,
        )
      : [];
  return {
    runs: structure.runs,
    visibleTurnItems: scheduled.length === 0 ? structure.visibleTurnItems.slice(0, 1) : scheduled,
  };
}

export function selectThreadStartCheckpointInFullHistory(structure: ThreadStructure | null) {
  return hasThreadStartCheckpoint(structure, false);
}

export function selectThreadStartCheckpointInPagedHistory(structure: ThreadStructure | null) {
  return hasThreadStartCheckpoint(structure, true);
}

/** The rows ChatView needs for prompts and compaction: messages, not tool activity. */
export function selectConversationRows(
  rows: Rows,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return rows.filter(
    (row): row is OrchestrationV2ProjectedTurnItem =>
      isCompleteTurnItemRow(row) &&
      (row.item.type === "user_message" || row.item.type === "assistant_message"),
  );
}

export function selectCompactionRows(rows: Rows): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return rows.filter(
    (row): row is OrchestrationV2ProjectedTurnItem =>
      isCompleteTurnItemRow(row) && row.item.type === "compaction",
  );
}

export function selectHasDeferredTurnWork(rows: Rows): boolean {
  return rows.some((row) => row.item.deferredWork?.deferredTurn === true);
}

/** Fork Bot mention receipt rows, kept separate from tool activity so ChatView skips tool re-renders. */
export function selectBotMentionReceiptRows(
  rows: Rows,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return rows.filter(
    (row): row is OrchestrationV2ProjectedTurnItem =>
      isCompleteTurnItemRow(row) &&
      row.item.type === "system_notice" &&
      row.item.botMentionReceipt !== undefined,
  );
}

/** User messages and question cards for ChatView's own timeline entry derivation (no tool rows). */
export function selectChatViewTimelineRows(
  rows: Rows,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return rows.filter(
    (row): row is OrchestrationV2ProjectedTurnItem =>
      isCompleteTurnItemRow(row) &&
      (row.item.type === "user_message" || row.item.type === "user_input_request"),
  );
}

/** Work rows with reasoning for useTimelineFollow's live reasoning check. */
export function selectReasoningRows(rows: Rows): Rows {
  return rows.filter((row) => row.item.type === "reasoning");
}
