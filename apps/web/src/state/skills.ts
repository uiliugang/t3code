import { useAtomValue } from "@effect/atom-react";
import {
  createSkillAtoms,
  type MergedSkillsRegistry,
  type SkillSyncBridgeStatus,
} from "@t3tools/client-runtime/state/skills";
import type { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { tagAtoms, useMergedTagRegistry } from "./tags";
import { useAtomCommand } from "./use-atom-command";

const connectedEnvironmentIdsAtom = environmentSummaries.connectedEnvironmentIdsAtom;

/** Connected environments advertising cross-environment skill sync. */
export const skillSyncEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.skillSync ===
      true,
  ),
).pipe(Atom.withLabel("web-skill-sync-environment-ids"));

/** Connected environments whose loaded server config lacks `capabilities.skillSync`. */
export const legacyEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter((environmentId) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config !== null && config.environment.capabilities.skillSync !== true;
  }),
).pipe(Atom.withLabel("web-skill-legacy-environment-ids"));

function readTrustedPeerEnvironmentIds(
  atomRegistry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): ReadonlySet<EnvironmentId> | undefined {
  const result = atomRegistry.get(peerLinkEnvironment.list({ environmentId, input: {} }));
  if (!AsyncResult.isSuccess(result)) return undefined;
  const now = DateTime.makeUnsafe(Date.now());
  const trusted = new Set<EnvironmentId>();
  for (const link of result.value.links) {
    if (
      link.access === "full-access" &&
      link.status !== "expired" &&
      DateTime.isGreaterThan(link.expiresAt, now)
    ) {
      trusted.add(link.environmentId);
    }
  }
  return trusted;
}

export const skillAtoms = createSkillAtoms(connectionAtomRuntime, {
  skillSyncEnvironmentIdsAtom,
  legacyEnvironmentIdsAtom,
  connectedEnvironmentIdsAtom,
  getEnvironmentCapabilities: (atomRegistry, environmentId) =>
    atomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities,
  getTagSnapshot: (atomRegistry, environmentId) => {
    const result = atomRegistry.get(tagAtoms.environmentTagsAtom({ environmentId, input: {} }));
    return AsyncResult.isSuccess(result) ? result.value : undefined;
  },
  getTrustedPeerEnvironmentIds: readTrustedPeerEnvironmentIds,
});

export function useMergedSkillsRegistry(): MergedSkillsRegistry {
  return useAtomValue(skillAtoms.mergedSkillsRegistryAtom);
}

export function useSkillSyncBridgeStatus(): SkillSyncBridgeStatus {
  return useAtomValue(skillAtoms.skillSyncBridgeStatusAtom);
}

export function useSkillActions() {
  const updatePolicyOrScope = useAtomCommand(skillAtoms.updatePolicyOrScope, {
    reportFailure: false,
  });
  const resolveConflict = useAtomCommand(skillAtoms.resolveConflict, { reportFailure: false });
  const setCliExport = useAtomCommand(skillAtoms.setCliExport, { reportFailure: false });
  const readPackageFile = useAtomCommand(skillAtoms.readPackageFile, { reportFailure: false });
  const mutate = useAtomCommand(skillAtoms.mutate, { reportFailure: false });
  const inspect = useAtomCommand(skillAtoms.inspect, { reportFailure: false });
  const setBridgeOptIn = useAtomCommand(skillAtoms.setBridgeOptIn, { reportFailure: false });
  const reconcileNow = useAtomCommand(skillAtoms.reconcileNow, { reportFailure: false });

  return {
    updatePolicyOrScope,
    resolveConflict,
    setCliExport,
    readPackageFile,
    mutate,
    inspect,
    setBridgeOptIn,
    reconcileNow,
  };
}

/**
 * Triggers client-bridge skill & tag reconciliation whenever the connected `skillSync`
 * environment set or merged tag registry changes, without blocking render or re-triggering
 * on bridge status updates.
 */
export function useAutoReconcileSkillsBridge(): void {
  const skillSyncEnvIds = useAtomValue(skillSyncEnvironmentIdsAtom);
  const connectedEnvIds = useAtomValue(connectedEnvironmentIdsAtom);
  const tagRegistry = useMergedTagRegistry();
  const reconcileNow = useAtomCommand(skillAtoms.reconcileNow, { reportFailure: false });
  const lastTriggeredKeyRef = useRef<string | null>(null);

  const reconcileTriggerKey = (() => {
    if (connectedEnvIds.length < 2 || skillSyncEnvIds.length === 0) return null;
    const skillSyncKey = [...skillSyncEnvIds].sort().join(",");
    const connectedKey = [...connectedEnvIds].sort().join(",");
    const tagsKey = tagRegistry.allTags
      .map((tag) => `${tag.id}:${tag.updatedAt}:${tag.deletedAt ?? ""}`)
      .join("|");
    const repoBindingsKey = tagRegistry.repositoryTags
      .map((binding) => `${binding.repositoryKey}:${binding.tagId}:${binding.updatedAt}`)
      .join("|");
    return `${skillSyncKey};${connectedKey};${tagsKey};${repoBindingsKey}`;
  })();

  const triggerReconcile = useEffectEvent(() => {
    void reconcileNow(undefined);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles the cross-environment skill/tag bridge when connected skillSync environments or tags change
  useEffect(() => {
    if (reconcileTriggerKey === null) {
      lastTriggeredKeyRef.current = null;
      return;
    }
    if (lastTriggeredKeyRef.current === reconcileTriggerKey) return;
    lastTriggeredKeyRef.current = reconcileTriggerKey;
    triggerReconcile();
  }, [reconcileTriggerKey]);
}
