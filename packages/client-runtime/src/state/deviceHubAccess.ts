/**
 * `<img>`, `EventSource`, and `WebSocket` cannot set bearer or DPoP headers, so bearer and DPoP
 * connections mint a short-lived WebSocket ticket and pass it as `wsTicket`, the same way the
 * app's own `/ws` upgrade authenticates. Callers fetch a fresh one each time they (re)connect a
 * stream.
 */
import { SSH_BRIDGE_TICKET_QUERY_PARAM } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { HttpClient } from "effect/http";

import { issueWebSocketTicketWithFallback } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { resolveBridgeApiTicket } from "../connection/bridgeHost.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  RemoteEnvironmentAuthFetchError,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { DEVICE_HUB_ACCESS_EXPIRY_MARGIN_MS, type DeviceHubAccess } from "../device/hubAccess.ts";

export {
  type DeviceHubAccess,
  isDeviceHubAccessExpired,
  withDeviceHubQuery,
} from "../device/hubAccess.ts";

const TICKET_TIMEOUT_MS = 8_000;

/** Reusable across media requests until it expires; only for connections that send credentials. */
export const mintMediaTicket = Effect.fn("clientRuntime.state.mintMediaTicket")(function* (
  prepared: PreparedConnection,
) {
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  // Each attempt signs its own URL, so the bare-path fallback carries a matching DPoP proof.
  return yield* issueWebSocketTicketWithFallback("media", (use) =>
    executeAuthenticatedEnvironmentHttpRequest({
      prepared,
      signer,
      remoteAuthorization,
      group: "auth",
      method: "POST",
      url: (urls) =>
        use === undefined ? urls.webSocketTicket() : urls.webSocketTicketFor({ params: { use } }),
      timeoutMs: TICKET_TIMEOUT_MS,
      request: ({ client, headers }) =>
        use === undefined
          ? client.webSocketTicket({ headers })
          : client.webSocketTicketFor({ headers, params: { use } }),
    }),
  );
});

const attachMediaTicket = Effect.fnUntraced(function* (
  prepared: PreparedConnection,
  query: Record<string, string>,
) {
  const ticket = yield* mintMediaTicket(prepared);
  query.wsTicket = Redacted.value(ticket.ticket);
  const nowMs = yield* Clock.currentTimeMillis;
  const expiresAt = DateTime.toEpochMillis(ticket.expiresAt);
  // Ignore skewed or already-expired timestamps so a clock ahead of the server cannot loop refreshes.
  return Number.isFinite(expiresAt) && expiresAt - nowMs > DEVICE_HUB_ACCESS_EXPIRY_MARGIN_MS
    ? expiresAt
    : undefined;
});

export const resolveDeviceHubAccess = Effect.fn("clientRuntime.state.resolveDeviceHubAccess")(
  function* (input: {
    readonly prepared: PreparedConnection;
    readonly hubBasePath: string;
  }): Effect.fn.Return<DeviceHubAccess, RemoteEnvironmentRequestError, HttpClient.HttpClient> {
    const media = input.prepared.mediaOrigins;
    const transport = input.prepared.browserMedia;
    if (transport) {
      const httpBase = "https://noise.invalid" + input.hubBasePath;
      const query: Record<string, string> = {};
      // Direct Noise authenticates at the session layer; bridged Host B over Noise still
      // carries `httpAuthorization` and requires Host B's own media `wsTicket`.
      const expiresAt =
        input.prepared.httpAuthorization !== null
          ? yield* attachMediaTicket(input.prepared, query)
          : undefined;
      return {
        httpBase,
        wsBase: httpBase.replace(/^http/, "ws"),
        credentials: false,
        encrypted: true,
        query,
        transport,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      };
    }
    if (media) {
      const base = input.hubBasePath === "/api/device-hub" ? media.device : media.browser;
      const httpBase = base + input.hubBasePath;
      const query: Record<string, string> = {};
      const expiresAt =
        input.prepared.httpAuthorization !== null
          ? yield* attachMediaTicket(input.prepared, query)
          : undefined;
      return {
        httpBase,
        wsBase: httpBase.replace(/^http/, "ws"),
        credentials: false,
        query,
        encrypted: true,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      };
    }
    if (input.prepared.transport === "noise")
      return yield* new RemoteEnvironmentAuthFetchError({
        ...translatableMessage(msg("Could not authorize the environment request.")),
        cause: "Encrypted media transport is unavailable",
      });
    const httpBase = environmentEndpointUrl(input.prepared.httpBaseUrl, input.hubBasePath);
    const wsBase = httpBase.replace(/^http/, "ws");
    const bridgeQuery: Record<string, string> = {};
    const bridgeTicket = yield* resolveBridgeApiTicket(input.prepared.bridgeAuth);
    if (bridgeTicket !== undefined) {
      bridgeQuery[SSH_BRIDGE_TICKET_QUERY_PARAM] = bridgeTicket;
    }
    if (input.prepared.httpAuthorization === null) {
      return { httpBase, wsBase, query: bridgeQuery, credentials: true };
    }
    const expiresAt = yield* attachMediaTicket(input.prepared, bridgeQuery);
    return {
      httpBase,
      wsBase,
      query: bridgeQuery,
      credentials: false,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
  },
);
