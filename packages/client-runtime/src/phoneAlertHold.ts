import {
  type EnvironmentId,
  isManagedSettingPath,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-i18n";

import type {
  EnvironmentConnectionPhase,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";
import type { MatrixEnvironment } from "./environmentMatrix.ts";
import type { SwitchTarget } from "./scopedSwitch.ts";

type PhoneAlertServerConfig = Pick<
  EnvironmentServerConfig,
  "environment" | "settings" | "managedPolicy"
>;

interface PhoneAlertEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: PhoneAlertServerConfig | null;
}

export const PHONE_ALERT_HOLD_TITLE = msg("Hold phone alerts while you're at your computer");
export const PHONE_ALERT_HOLD_DESCRIPTION = msg(
  "A finished turn waits up to two minutes, and reading it first skips the alert. Approvals, questions and failures alert right away.",
);

function settingLock(serverConfig: PhoneAlertServerConfig, canWrite: boolean): string | Msg | null {
  if (!canWrite) return msg("View only");
  const policy = serverConfig.managedPolicy;
  return policy !== undefined && isManagedSettingPath(policy, "holdPhoneAlertsAtComputer")
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;
}

/**
 * The environments the switch covers, all at once: those that publish activity and can hold alerts.
 * The server names `agentActivityPublishing` once per connection, so a client that knows better says
 * so with `publishingId`.
 */
export function phoneAlertHoldTargets<Environment extends PhoneAlertEnvironment>(
  environments: ReadonlyArray<Environment>,
  canWrite: (environmentId: EnvironmentId) => boolean,
  publishingId: EnvironmentId | null = null,
): ReadonlyArray<SwitchTarget<Environment & MatrixEnvironment>> {
  return environments.flatMap((environment) => {
    const { connection, environmentId, serverConfig } = environment;
    if (connection.phase !== "connected" || serverConfig === null) return [];
    const { agentActivityPublishing, phoneAlertHold } = serverConfig.environment.capabilities;
    if (phoneAlertHold !== true) return [];
    if (agentActivityPublishing !== true && environmentId !== publishingId) return [];
    const lock = settingLock(serverConfig, canWrite(environmentId));
    return [
      {
        environment: {
          ...environment,
          machine: resolveEnvironmentMachineKind(serverConfig),
          online: true,
        },
        on: serverConfig.settings.holdPhoneAlertsAtComputer,
        blocked: { on: lock, off: lock },
      },
    ];
  });
}
