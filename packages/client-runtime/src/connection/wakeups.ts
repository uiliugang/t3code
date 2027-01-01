import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

import type { AppStateSource } from "../rpc/backgroundActivity.ts";

export type ConnectionWakeup =
  | "application-active"
  | "application-active-probe"
  | "application-active-long"
  | "application-focused"
  /** A session became available without replacing a signed-in account. */
  | "credentials-loaded"
  /** The signed-in account was replaced or signed out. */
  | "credentials-changed"
  | "network-changed"
  | "secure-storage-available"
  | { readonly type: "host-key-changed" | "relay-policy-changed"; readonly environmentId: string };

function isApplicationActiveWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-probe" ||
    reason === "application-active-long"
  );
}

export function resetsRetryBackoff(reason: ConnectionWakeup): boolean {
  return (
    isApplicationActiveWakeup(reason) ||
    reason === "network-changed" ||
    reason === "credentials-loaded" ||
    typeof reason === "object"
  );
}

// A resume from suspension leaves freshness to the supervisor's probe: a socket that answers it has
// delivered every earlier update, and a socket that fails it is replaced, which resubscribes.
export function shouldResubscribeAfterWakeup(reason: ConnectionWakeup): boolean {
  return reason === "application-active";
}

// A brief app switch (the mobile probe) does not justify listing the whole account again.
export function shouldRelistAccountAfterWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-long" ||
    reason === "application-focused"
  );
}

// Focus fires on every window switch; any wakeup would arm a running probe's silent-socket check.
export function reachesConnectionSupervisor(reason: ConnectionWakeup): boolean {
  return reason !== "application-focused" && reason !== "secure-storage-available";
}

export function shouldRetryCatalogHydrationAfterWakeup(reason: ConnectionWakeup): boolean {
  return (
    reason === "secure-storage-available" ||
    reason === "application-focused" ||
    isApplicationActiveWakeup(reason)
  );
}

/** Whether the user can currently see the client, as its platform reports it. */
export interface ClientVisibilitySource {
  readonly current: () => boolean;
  readonly onChange: (listener: (visible: boolean) => void) => () => void;
}

export class ConnectionWakeups extends Context.Service<
  ConnectionWakeups,
  {
    readonly changes: Stream.Stream<ConnectionWakeup>;
    /** Absent on web and desktop, which count as open for as long as they run. */
    readonly appState?: AppStateSource;
    /** Absent on mobile, which reports lifecycle through `appState` instead. */
    readonly visibility?: ClientVisibilitySource;
  }
>()("@t3tools/client-runtime/connection/wakeups/ConnectionWakeups") {}

const make = (service: ConnectionWakeups["Service"]) => ConnectionWakeups.of(service);

export const layer = (service: ConnectionWakeups["Service"]) =>
  Layer.succeed(ConnectionWakeups, make(service));
