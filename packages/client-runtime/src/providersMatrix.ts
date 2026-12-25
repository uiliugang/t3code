import { isManagedSettingPath, type ServerProvider } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import type { EnvironmentServerConfig } from "./connection/presentation.ts";
import type { MatrixEnvironment } from "./environmentMatrix.ts";

export interface ProvidersEnvironment extends MatrixEnvironment {
  /** Null while offline, or until its config arrives. */
  readonly config: EnvironmentServerConfig | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly canManage: boolean;
  /** For settings that belong to no provider, such as how often they are checked. */
  readonly canWriteSettings: boolean;
}

export function providerSettingLock({ canManage, config }: ProvidersEnvironment, path: string) {
  if (!canManage) return msg("View only");
  const policy = config?.managedPolicy;
  return policy !== undefined && isManagedSettingPath(policy, path)
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;
}
