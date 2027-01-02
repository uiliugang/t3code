import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";

import { isGloballyRoutable } from "../mcp/McpWebhookTransport.ts";

export const OFFICIAL_RELAY_ORIGIN = "https://relay.t3.codes";
export const OFFICIAL_RELAY_HOST = new URL(OFFICIAL_RELAY_ORIGIN).hostname.toLowerCase();

/**
 * Local host opt-in allowing the official HTTPS relay (`https://relay.t3.codes:443`) to resolve
 * through RFC 2544 TUN Fake-IP addresses (`198.18.0.0/15`) used by macOS/Linux TUN proxies.
 * Never writable by remote clients or linked relay configs.
 */
export const RELAY_ALLOW_FAKE_IP_ENV = "T3CODE_RELAY_ALLOW_FAKE_IP";

export const RELAY_FAKE_IP_BLOCKED_CODE = "E_RELAY_FAKE_IP_BLOCKED";

const tunFakeIpV4 = new NodeNet.BlockList();
tunFakeIpV4.addSubnet("198.18.0.0", 15, "ipv4");

export const isTunFakeIpAddress = (address: string): boolean =>
  NodeNet.isIP(address) === 4 && tunFakeIpV4.check(address, "ipv4");

export function isOfficialRelayRequestUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    (url.port === "" || url.port === "443") &&
    url.username === "" &&
    url.password === "" &&
    url.hostname.toLowerCase() === OFFICIAL_RELAY_HOST
  );
}

function isAllowedRelayRequestUrl(url: URL): boolean {
  if (
    url.protocol !== "https:" ||
    (url.port !== "" && url.port !== "443") ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return false;
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (NodeNet.isIP(host) !== 0) {
    return isGloballyRoutable(host);
  }
  return true;
}

export type RelayDnsLookup = (
  hostname: string,
  options: NodeDns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: NodeDns.LookupAddress[]) => void,
) => void;

export interface RelayHttpTransportOptions {
  readonly allowOfficialRelayFakeIp?: boolean;
  readonly dnsLookup?: RelayDnsLookup;
}

export function createRelayLookup(options: RelayHttpTransportOptions = {}): NodeNet.LookupFunction {
  const allowOfficialRelayFakeIp = options.allowOfficialRelayFakeIp === true;
  const resolveAll: RelayDnsLookup =
    options.dnsLookup ??
    ((hostname, lookupOptions, callback) => NodeDns.lookup(hostname, lookupOptions, callback));

  return (hostname, lookupOptions, callback) => {
    resolveAll(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "");
      if (addresses.length === 0) {
        return callback(
          Object.assign(new Error(`${hostname} is not a public address`), { code: "ECONNREFUSED" }),
          "",
        );
      }

      const normalizedHost = hostname.toLowerCase();
      const nonGlobal = addresses.filter((address) => !isGloballyRoutable(address.address));
      if (nonGlobal.length > 0) {
        const allFakeIp = nonGlobal.every((address) => isTunFakeIpAddress(address.address));
        if (allFakeIp && normalizedHost === OFFICIAL_RELAY_HOST) {
          if (!allowOfficialRelayFakeIp) {
            return callback(
              Object.assign(
                new Error(
                  `${hostname} resolved to a TUN Fake-IP address (${nonGlobal[0]!.address}); add ${hostname} to your proxy fake-ip-filter or set ${RELAY_ALLOW_FAKE_IP_ENV}=true`,
                ),
                { code: RELAY_FAKE_IP_BLOCKED_CODE },
              ),
              "",
            );
          }
        } else {
          return callback(
            Object.assign(new Error(`${hostname} is not a public address`), {
              code: "ECONNREFUSED",
            }),
            "",
          );
        }
      }

      if (lookupOptions.all === true) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };
}

export function makeRelayHttpClientLayer(
  options: RelayHttpTransportOptions = {},
): Layer.Layer<HttpClient.HttpClient> {
  const lookup = createRelayLookup(options);
  const baseLayer = NodeHttpClient.layerNodeHttpOptions({ lookup });
  return Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return client.pipe(
        HttpClient.transform((response, request) => {
          const parsed = URL.parse(request.url);
          if (parsed === null || !isAllowedRelayRequestUrl(parsed)) {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.InvalidUrlError({
                  request,
                  description:
                    "Relay requests require a globally routable HTTPS origin on port 443 without credentials.",
                }),
              }),
            );
          }
          return response;
        }),
      );
    }),
  ).pipe(Layer.provide(baseLayer));
}

export const allowOfficialRelayFakeIpConfig = Config.String(RELAY_ALLOW_FAKE_IP_ENV).pipe(
  Config.withDefault(""),
  Config.map((value) => value === "true"),
);

export const layer: Layer.Layer<HttpClient.HttpClient> = Layer.unwrap(
  allowOfficialRelayFakeIpConfig.pipe(
    Effect.orElseSucceed(() => false),
    Effect.map((allowOfficialRelayFakeIp) =>
      makeRelayHttpClientLayer({ allowOfficialRelayFakeIp }),
    ),
  ),
);
