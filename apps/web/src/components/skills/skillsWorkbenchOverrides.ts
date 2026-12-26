import type {
  MergedSkillsRegistry,
  SkillSyncBridgeStatus,
} from "@t3tools/client-runtime/state/skills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId, SkillSnapshot } from "@t3tools/contracts";
import { createContext, useContext } from "react";

import type { useSkillActions } from "../../state/skills";

export interface SkillWorkbenchEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
}

export interface SkillsWorkbenchOverrides {
  readonly registry?: MergedSkillsRegistry;
  readonly tagRegistry?: MergedTagRegistry;
  readonly bridgeStatus?: SkillSyncBridgeStatus;
  readonly environments?: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly marketplaceEnvironmentIds?: ReadonlyArray<EnvironmentId>;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string>;
  readonly actions?: ReturnType<typeof useSkillActions>;
  readonly legacySnapshots?: ReadonlyMap<EnvironmentId, SkillSnapshot>;
  readonly bridgeOptInByEnvironment?: ReadonlyMap<EnvironmentId, boolean>;
  readonly permissions?: {
    readonly canManage?: boolean;
    readonly canManageByEnvironment?: ReadonlyMap<EnvironmentId, boolean>;
    readonly canUpdatePolicy?: boolean;
    readonly canUpdatePolicyByEnvironment?: ReadonlyMap<EnvironmentId, boolean>;
    readonly canResolveConflict?: boolean;
    readonly canSetCliExport?: boolean;
    readonly canSetBridgeOptIn?: boolean;
    readonly canReadPackageFile?: boolean;
    readonly canReadPackageFileByEnvironment?: ReadonlyMap<EnvironmentId, boolean>;
    readonly canUseMarketplace?: boolean;
    readonly canUseMarketplaceByEnvironment?: ReadonlyMap<EnvironmentId, boolean>;
  };
}

export const SkillsWorkbenchOverridesContext = createContext<SkillsWorkbenchOverrides | null>(null);

export function useSkillsWorkbenchOverrides(): SkillsWorkbenchOverrides | null {
  return useContext(SkillsWorkbenchOverridesContext);
}
