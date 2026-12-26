import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  awaitSubscriptionAtomValue,
  createSkillAtoms,
  DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  type MergedSkillsRegistry,
  type SkillSyncBridgeStatus,
} from "@t3tools/client-runtime/state/skills";
import {
  AuthAccessReadScope,
  maxSkillDefinitionClock,
  sessionGrantsScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { useEffect, useEffectEvent, useRef } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList } from "./environmentAtomList";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { tagAtoms } from "./tags";
import { useAtomCommand } from "./use-atom-command";

const connectedEnvironmentIdsAtom = environmentSummaries.connectedEnvironmentIdsAtom;
const AUTO_RECONCILE_DEBOUNCE_MS = 200;

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** Connected environments advertising cross-environment skill sync. */
const skillSyncEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.skillSync ===
      true,
  ),
).pipe(Atom.withLabel("web-skill-sync-environment-ids"));

/** Connected environments advertising the skills marketplace discovery APIs. */
const skillMarketplaceEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .skillMarketplace === true,
  ),
).pipe(Atom.withLabel("web-skill-marketplace-environment-ids"));

/** Connected environments whose loaded server config lacks `capabilities.skillSync`. */
const legacyEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter((environmentId) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config !== null && config.environment.capabilities.skillSync !== true;
  }),
).pipe(Atom.withLabel("web-skill-legacy-environment-ids"));

function readTagSnapshot(atomRegistry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) {
  return awaitSubscriptionAtomValue(
    atomRegistry,
    tagAtoms.environmentTagsAtom({ environmentId, input: {} }),
    DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  );
}

const readTrustedPeerEnvironmentIds = Effect.fn("skills.readTrustedPeerEnvironmentIds")(function* (
  atomRegistry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Effect.fn.Return<ReadonlySet<EnvironmentId> | undefined> {
  const config = atomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (!offersLinkedEnvironments(config)) return undefined;
  const sessionState = yield* awaitSubscriptionAtomValue(
    atomRegistry,
    environmentSession.sessionStateAtom(environmentId),
    DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  );
  if (sessionState === undefined || !sessionGrantsScope(sessionState, AuthAccessReadScope)) {
    return undefined;
  }
  const list = yield* awaitSubscriptionAtomValue(
    atomRegistry,
    peerLinkEnvironment.list({ environmentId, input: {} }),
    DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  );
  if (list === undefined) return undefined;
  const now = yield* DateTime.now;
  const trusted = new Set<EnvironmentId>();
  for (const link of list.links) {
    if (
      link.access === "full-access" &&
      link.status !== "expired" &&
      DateTime.isGreaterThan(link.expiresAt, now)
    ) {
      trusted.add(link.environmentId);
    }
  }
  return trusted;
});

const baseSkillAtoms = createSkillAtoms(connectionAtomRuntime, {
  skillSyncEnvironmentIdsAtom,
  marketplaceEnvironmentIdsAtom: skillMarketplaceEnvironmentIdsAtom,
  legacyEnvironmentIdsAtom,
  connectedEnvironmentIdsAtom,
  getEnvironmentCapabilities: (atomRegistry, environmentId) =>
    atomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities,
  getTagSnapshot: readTagSnapshot,
  getTrustedPeerEnvironmentIds: readTrustedPeerEnvironmentIds,
});

export const skillAtoms = {
  ...baseSkillAtoms,
  marketplacePermissionsAtom: environmentAtomList(
    "web-skill-marketplace-permissions",
    (environmentId) => baseSkillAtoms.marketplaceInstall.permissionAtom(environmentId),
  ),
};

export const hasSkillAttentionAtom = Atom.make((get): boolean => {
  const registry = get(skillAtoms.mergedSkillsRegistryAtom);
  return registry.conflictCount > 0 || registry.failedCount > 0;
}).pipe(Atom.withLabel("web-has-skill-attention"));

export const skillMutatePermissionsAtom = environmentAtomList(
  "web-skill-mutate-permissions",
  (environmentId) => skillAtoms.mutate.permissionAtom(environmentId),
);

export const skillUpdatePolicyPermissionsAtom = environmentAtomList(
  "web-skill-update-policy-permissions",
  (environmentId) => skillAtoms.updatePolicyOrScope.permissionAtom(environmentId),
);

export const skillReadPackageFilePermissionsAtom = environmentAtomList(
  "web-skill-read-package-file-permissions",
  (environmentId) => skillAtoms.readPackageFile.permissionAtom(environmentId),
);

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
  const marketplaceCatalog = useAtomCommand(skillAtoms.marketplaceCatalog, {
    reportFailure: false,
  });
  const marketplaceSearch = useAtomCommand(skillAtoms.marketplaceSearch, {
    reportFailure: false,
  });
  const marketplacePreview = useAtomCommand(skillAtoms.marketplacePreview, {
    reportFailure: false,
  });
  const marketplaceInstall = useAtomCommand(skillAtoms.marketplaceInstall, {
    reportFailure: false,
  });
  const setBridgeOptIn = useAtomCommand(skillAtoms.setBridgeOptIn, { reportFailure: false });
  const reconcileNow = useAtomCommand(skillAtoms.reconcileNow, { reportFailure: false });

  return {
    updatePolicyOrScope,
    resolveConflict,
    setCliExport,
    readPackageFile,
    mutate,
    inspect,
    marketplaceCatalog,
    marketplaceSearch,
    marketplacePreview,
    marketplaceInstall,
    setBridgeOptIn,
    reconcileNow,
  };
}

const skillsBridgeTriggerKeyAtom = Atom.make((get): string | null => {
  const connectedEnvIds = get(connectedEnvironmentIdsAtom);
  const skillSyncEnvIds = get(skillSyncEnvironmentIdsAtom);
  if (connectedEnvIds.length < 2 || skillSyncEnvIds.length === 0) return null;

  const skillSyncSet = new Set(skillSyncEnvIds);
  const sortedConnected = [...connectedEnvIds].sort(compareStrings);
  const envParts: Array<string> = [];

  for (const environmentId of sortedConnected) {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const caps = config?.environment.capabilities;
    const supportsTags = caps?.repositoryTags === true;
    const supportsSkills = skillSyncSet.has(environmentId);
    const bridgeOptIn =
      get(serverEnvironment.settingsValueAtom(environmentId))?.skillSyncBridgeOptIn === true;

    let tagSig = "na";
    if (supportsTags) {
      const tagResult = get(tagAtoms.environmentTagsAtom({ environmentId, input: {} }));
      if (AsyncResult.isSuccess(tagResult)) {
        const tagsPart = [...tagResult.value.tags]
          .sort((left, right) => compareStrings(left.id, right.id))
          .map(
            (tag) =>
              `${tag.id}:${tag.updatedAt}:${tag.deletedAt ?? ""}:${tag.mergedIntoTagId ?? ""}`,
          )
          .join(",");
        const bindingsPart = [...tagResult.value.repositoryTags]
          .sort((left, right) => {
            const byRepo = compareStrings(left.repositoryKey, right.repositoryKey);
            return byRepo !== 0 ? byRepo : compareStrings(left.tagId, right.tagId);
          })
          .map(
            (binding) =>
              `${binding.repositoryKey}:${binding.tagId}:${binding.updatedAt}:${binding.deletedAt ?? ""}`,
          )
          .join(",");
        tagSig = `ready:${tagsPart}#${bindingsPart}`;
      } else {
        tagSig = "pending";
      }
    }

    let skillSig = "na";
    if (supportsSkills) {
      const skillResult = get(skillAtoms.environmentSkillSyncAtom({ environmentId, input: {} }));
      if (AsyncResult.isSuccess(skillResult)) {
        const defsPart = [...skillResult.value.definitions]
          .sort((left, right) => compareStrings(left.id, right.id))
          .map((definition) => {
            const clock = maxSkillDefinitionClock(definition);
            return `${definition.id}:${clock.physicalMs}:${clock.logical}:${clock.environmentId}:${definition.desiredRelease.value.digest}:${definition.propagation.value.mode}:${definition.deleted.value ?? ""}`;
          })
          .join(",");
        const installsPart = [...skillResult.value.installations]
          .sort((left, right) => compareStrings(left.skillId, right.skillId))
          .map(
            (installation) =>
              `${installation.skillId}:${installation.status}:${installation.installedDigest ?? ""}`,
          )
          .join(",");
        skillSig = `ready:${defsPart}#${installsPart}`;
      } else {
        skillSig = "pending";
      }
    }

    envParts.push(
      `${environmentId}|t=${supportsTags ? 1 : 0}|s=${supportsSkills ? 1 : 0}|opt=${bridgeOptIn ? 1 : 0}|tags=${tagSig}|skills=${skillSig}`,
    );
  }

  return envParts.join(";");
}).pipe(Atom.withLabel("web-skills-bridge-trigger-key"));

/**
 * Triggers client-bridge skill & tag reconciliation whenever the connected `skillSync`
 * environment set, tag readiness/revisions, skill sync revisions, or bridge opt-in flags change,
 * coalesced via a short debounce and the single-flight coordinator.
 */
export function useAutoReconcileSkillsBridge(): void {
  const reconcileTriggerKey = useAtomValue(skillsBridgeTriggerKeyAtom);
  const reconcileNow = useAtomCommand(skillAtoms.reconcileNow, { reportFailure: false });
  const lastTriggeredKeyRef = useRef<string | null>(null);

  const triggerReconcile = useEffectEvent(() => {
    void reconcileNow(undefined);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces cross-environment skill/tag bridge reconciliation when connected environments, tags, skill revisions, or opt-in flags change
  useEffect(() => {
    if (reconcileTriggerKey === null) {
      lastTriggeredKeyRef.current = null;
      return;
    }
    if (lastTriggeredKeyRef.current === reconcileTriggerKey) return;
    const timer = globalThis.setTimeout(() => {
      lastTriggeredKeyRef.current = reconcileTriggerKey;
      triggerReconcile();
    }, AUTO_RECONCILE_DEBOUNCE_MS);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [reconcileTriggerKey]);
}
