import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";

import {
  readThreadProjectionThread,
  readThreadShell,
  readThreadSubagents,
} from "../state/entities";
import { isUnconnectedCrossEnvTarget, readPeerLinkLabel } from "../state/linkedThreadView";
import {
  canOpenLinkedThreadInPanel,
  canOpenThreadInPanel,
  isDirectParentThread,
  matchesPanelSubagent,
} from "./sideChatPane";

/** Whether `targetRef` can open as a read-only linked tab beside `panelRef` (excluding direct parents and pop-outs). */
export function canOpenLinkedReadInPanel(
  targetRef: ScopedThreadRef,
  panelRef: ScopedThreadRef | null | undefined,
): panelRef is ScopedThreadRef {
  if (!canOpenLinkedThreadInPanel(targetRef, panelRef ?? null)) return false;
  const panelMeta = readThreadShell(panelRef!) ?? readThreadProjectionThread(panelRef!);
  return !isDirectParentThread(targetRef, panelRef!, panelMeta);
}

/** Whether a directly connected chip or read link refers to a subagent that should open in `panelRef`'s panel. */
export function isSubagentSidePanelTarget(
  targetRef: ScopedThreadRef,
  panelRef: ScopedThreadRef | null | undefined,
  shell: EnvironmentThreadShell | null = readThreadShell(targetRef),
): panelRef is ScopedThreadRef {
  if (panelRef == null || !canOpenThreadInPanel(targetRef, panelRef)) return false;
  const panelMeta = readThreadShell(panelRef) ?? readThreadProjectionThread(panelRef);
  if (isDirectParentThread(targetRef, panelRef, panelMeta)) return false;
  const targetMeta = shell?.source ?? shell ?? readThreadProjectionThread(targetRef);
  const kind = sideThreadKindOf(targetMeta);
  if (kind === "subagent" || kind === "provider-subagent") return true;
  if (targetMeta !== null) return false;
  return matchesPanelSubagent(targetRef, panelRef, readThreadSubagents(panelRef));
}

/** Whether a generic related-thread link (sender name, work log ref) can open beside `panelRef`. */
export function canOpenRelatedThreadInPanel(
  targetRef: ScopedThreadRef,
  panelRef: ScopedThreadRef | null | undefined,
): boolean {
  if (panelRef == null) return false;
  if (isUnconnectedCrossEnvTarget(targetRef, panelRef)) {
    return (
      readPeerLinkLabel(panelRef.environmentId, targetRef.environmentId) !== null &&
      canOpenLinkedReadInPanel(targetRef, panelRef)
    );
  }
  if (!canOpenThreadInPanel(targetRef, panelRef)) return false;
  const panelMeta = readThreadShell(panelRef) ?? readThreadProjectionThread(panelRef);
  if (isDirectParentThread(targetRef, panelRef, panelMeta)) return false;
  const shell = readThreadShell(targetRef);
  const targetMeta = shell?.source ?? shell ?? readThreadProjectionThread(targetRef);
  const kind = sideThreadKindOf(targetMeta);
  if (kind !== null) return true;
  if (targetMeta !== null) return false;
  return matchesPanelSubagent(targetRef, panelRef, readThreadSubagents(panelRef));
}
