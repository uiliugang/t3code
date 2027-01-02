import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { phoneAlertHoldTargets } from "./phoneAlertHold.ts";

function env(
  id: string,
  options: {
    readonly phase?: "connected" | "offline";
    readonly phoneAlertHold?: boolean;
    readonly agentActivityPublishing?: boolean;
    readonly holdPhoneAlertsAtComputer?: boolean;
    readonly locked?: boolean;
  } = {},
) {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: { phase: options.phase ?? "connected" },
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "darwin" as const, arch: "arm64" as const },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
          ...(options.phoneAlertHold === undefined
            ? {}
            : { phoneAlertHold: options.phoneAlertHold }),
          ...(options.agentActivityPublishing === undefined
            ? {}
            : { agentActivityPublishing: options.agentActivityPublishing }),
        },
      },
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        holdPhoneAlertsAtComputer: options.holdPhoneAlertsAtComputer ?? true,
      },
      ...(options.locked
        ? {
            managedPolicy: {
              organization: "Acme",
              lockedSettings: ["holdPhoneAlertsAtComputer"],
            },
          }
        : {}),
    },
  };
}

describe("phoneAlertHoldTargets", () => {
  it("gates on connected, capability, and publishing (with publishingId fallback)", () => {
    const targets = phoneAlertHoldTargets(
      [
        env("old-server", { agentActivityPublishing: true }),
        env("offline", { phase: "offline", phoneAlertHold: true, agentActivityPublishing: true }),
        env("not-publishing", { phoneAlertHold: true }),
        env("primary-publishing", { phoneAlertHold: true }),
        env("ready", {
          phoneAlertHold: true,
          agentActivityPublishing: true,
          holdPhoneAlertsAtComputer: false,
        }),
      ],
      () => true,
      EnvironmentId.make("primary-publishing"),
    );

    expect(targets.map((target) => [target.environment.environmentId, target.on])).toEqual([
      ["primary-publishing", true],
      ["ready", false],
    ]);
  });

  it("blocks writes when read-only or locked by managed policy", () => {
    const targets = phoneAlertHoldTargets(
      [
        env("readonly", { phoneAlertHold: true, agentActivityPublishing: true }),
        env("managed", { phoneAlertHold: true, agentActivityPublishing: true, locked: true }),
      ],
      (id) => id !== EnvironmentId.make("readonly"),
    );

    expect(
      targets.map((target) => target.blocked.on !== null && target.blocked.off !== null),
    ).toEqual([true, true]);
  });
});
