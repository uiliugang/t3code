import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  awaitSubscriptionAtomValue,
  createSkillAtoms,
  DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  type MergedSkillsRegistry,
  type SkillSyncBridgeStatus,
} from "@t3tools/client-runtime/state/skills";
import { AuthAccessReadScope, sessionGrantsScope, type EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { peerLinkEnvironment } from "./peerLinks";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { tagEnvironment } from "./tags";
import { useAtomCommand } from "./use-atom-command";

/** Connected environments advertising cross-environment skill sync. */
export const skillSyncEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.skillSync ===
      true,
  ),
).pipe(Atom.withLabel("mobile-skill-sync-environment-ids"));

/** Connected environments advertising the skills marketplace discovery APIs. */
export const skillMarketplaceEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .skillMarketplace === true,
  ),
).pipe(Atom.withLabel("mobile-skill-marketplace-environment-ids"));

/** Connected environments whose loaded server config lacks `capabilities.skillSync`. */
export const legacySkillEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter((environmentId) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config !== null && config.environment.capabilities.skillSync !== true;
  }),
).pipe(Atom.withLabel("mobile-skill-legacy-environment-ids"));

function readTagSnapshot(atomRegistry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) {
  return awaitSubscriptionAtomValue(
    atomRegistry,
    tagEnvironment.environmentTagsAtom({ environmentId, input: {} }),
    DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  );
}

const readTrustedPeerEnvironmentIds = Effect.fn("mobile.skills.readTrustedPeerEnvironmentIds")(
  function* (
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
  },
);

export const skillAtoms = createSkillAtoms(connectionAtomRuntime, {
  skillSyncEnvironmentIdsAtom,
  marketplaceEnvironmentIdsAtom: skillMarketplaceEnvironmentIdsAtom,
  legacyEnvironmentIdsAtom: legacySkillEnvironmentIdsAtom,
  connectedEnvironmentIdsAtom,
  getEnvironmentCapabilities: (atomRegistry, environmentId) =>
    atomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities,
  getTagSnapshot: readTagSnapshot,
  getTrustedPeerEnvironmentIds: readTrustedPeerEnvironmentIds,
  generateUuid: uuidv4,
});

export const mergedSkillsRegistryAtom = skillAtoms.mergedSkillsRegistryAtom;

export const hasSkillAttentionAtom = Atom.make((get): boolean => {
  const registry = get(mergedSkillsRegistryAtom);
  return registry.conflictCount > 0 || registry.failedCount > 0;
}).pipe(Atom.withLabel("mobile-has-skill-attention"));

export const skillEnvironmentIdsKey = (environmentIds: ReadonlyArray<EnvironmentId>): string =>
  environmentIds.join("\n");

function environmentPermissionAtomList(
  label: string,
  atom: (environmentId: EnvironmentId) => Atom.Atom<boolean>,
) {
  return Atom.family((key: string) =>
    Atom.make((get) =>
      key === "" ? [] : (key.split("\n") as EnvironmentId[]).map((id) => get(atom(id))),
    ).pipe(Atom.withLabel(`${label}:${key}`)),
  );
}

export const skillUpdatePolicyPermissionsAtom = environmentPermissionAtomList(
  "mobile-skill-update-policy-permissions",
  (environmentId) => skillAtoms.updatePolicyOrScope.permissionAtom(environmentId),
);

export const skillReadPackageFilePermissionsAtom = environmentPermissionAtomList(
  "mobile-skill-read-package-file-permissions",
  (environmentId) => skillAtoms.readPackageFile.permissionAtom(environmentId),
);

export const skillMarketplacePermissionsAtom = environmentPermissionAtomList(
  "mobile-skill-marketplace-permissions",
  (environmentId) => skillAtoms.marketplaceInstall.permissionAtom(environmentId),
);

export function useMergedSkillsRegistry(): MergedSkillsRegistry {
  return useAtomValue(mergedSkillsRegistryAtom);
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
