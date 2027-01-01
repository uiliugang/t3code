import * as Schema from "effect/Schema";
import {
  GuestShareCreateError,
  type GuestShareCreateInput,
  managedCapabilityDenial,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through T3 Connect, so a policy that turns Connect off hides sharing too.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
        readonly managedPolicy?: ServerConfig["managedPolicy"];
      }
    | undefined,
) {
  return (
    permitted &&
    config?.settings.guestSharingEnabled === true &&
    managedCapabilityDenial(config.managedPolicy, "connect") === undefined
  );
}

const isGuestShareCreateError = Schema.is(GuestShareCreateError);

export function guestShareConfirmation(error: unknown) {
  if (
    isGuestShareCreateError(error) &&
    error.reason === "direct_unavailable" &&
    error.availableHttpsTunnel
  ) {
    return { status: "confirm", tunnel: error.availableHttpsTunnel } as const;
  }
  return null;
}

export function guestShareCreateInput(
  threadId: ThreadId,
  state: { readonly status: string; readonly tunnel?: string },
): GuestShareCreateInput {
  return state.status === "confirm" && state.tunnel
    ? { threadId, confirmedHttpsTunnel: state.tunnel }
    : { threadId };
}
