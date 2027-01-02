import type * as NodeDns from "node:dns";

import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";

import { makeRelayEnvironmentClient } from "../relay/relayEnvironmentClient.ts";
import * as RelayHttpTransport from "./RelayHttpTransport.ts";

function resolveWith(
  lookup: ReturnType<typeof RelayHttpTransport.createRelayLookup>,
  hostname: string,
  all = false,
) {
  return new Promise<{
    readonly error: NodeJS.ErrnoException | null;
    readonly result?: string | ReadonlyArray<NodeDns.LookupAddress>;
  }>((resolve) => {
    lookup(hostname, { all }, (error, address) => {
      resolve({ error, result: address });
    });
  });
}

it.each([
  ["198.18.0.1", true],
  ["198.18.0.80", true],
  ["198.19.255.254", true],
  ["198.17.255.254", false],
  ["198.20.0.1", false],
  ["127.0.0.1", false],
  ["10.0.0.1", false],
  ["172.16.0.1", false],
  ["192.168.1.1", false],
  ["100.64.0.1", false],
  ["::1", false],
])("classifies %s as TUN Fake-IP: %s", (address, expected) => {
  expect(RelayHttpTransport.isTunFakeIpAddress(address)).toBe(expected);
});

it("blocks Fake-IP by default with an actionable code and allows official relay only when opted in", async () => {
  const fakeIpDns: RelayHttpTransport.RelayDnsLookup = (_hostname, _options, callback) =>
    callback(null, [{ address: "198.18.0.80", family: 4 }]);

  const strictLookup = RelayHttpTransport.createRelayLookup({
    allowOfficialRelayFakeIp: false,
    dnsLookup: fakeIpDns,
  });
  const blockedOfficial = await resolveWith(strictLookup, "relay.t3.codes");
  expect(blockedOfficial.error?.code).toBe(RelayHttpTransport.RELAY_FAKE_IP_BLOCKED_CODE);
  expect(blockedOfficial.error?.message).toContain(RelayHttpTransport.RELAY_ALLOW_FAKE_IP_ENV);

  const optedInLookup = RelayHttpTransport.createRelayLookup({
    allowOfficialRelayFakeIp: true,
    dnsLookup: fakeIpDns,
  });
  const allowedOfficial = await resolveWith(optedInLookup, "relay.t3.codes");
  expect(allowedOfficial.error).toBeNull();
  expect(allowedOfficial.result).toBe("198.18.0.80");

  // Custom relays must remain blocked even when Fake-IP opt-in is enabled for the official relay.
  const blockedCustom = await resolveWith(optedInLookup, "custom-relay.example.com");
  expect(blockedCustom.error?.code).toBe("ECONNREFUSED");
  expect(blockedCustom.error?.message).toContain("is not a public address");

  // Non-Fake-IP private/loopback addresses stay blocked even for relay.t3.codes when opted in.
  for (const privateIp of [
    "127.0.0.1",
    "10.0.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
  ]) {
    const privateLookup = RelayHttpTransport.createRelayLookup({
      allowOfficialRelayFakeIp: true,
      dnsLookup: (_host, _opts, cb) => cb(null, [{ address: privateIp, family: 4 }]),
    });
    const result = await resolveWith(privateLookup, "relay.t3.codes");
    expect(result.error?.code).toBe("ECONNREFUSED");
  }
});

it.effect("rejects plaintext HTTP, credentials, non-443 ports, and non-public IP literals", () =>
  Effect.gen(function* () {
    const client = Context.get(
      yield* Layer.build(
        RelayHttpTransport.makeRelayHttpClientLayer({
          allowOfficialRelayFakeIp: true,
          dnsLookup: (_host, _opts, cb) => cb(null, [{ address: "198.18.0.80", family: 4 }]),
        }),
      ),
      HttpClient.HttpClient,
    );
    for (const url of [
      "http://relay.t3.codes/v1/environments/env/agent-activity/wake",
      "https://relay.t3.codes:8443/v1/environments/env/agent-activity/wake",
      "https://relay.example.com:8443/v1/environments/env/agent-activity/wake",
      "https://user:pass@relay.t3.codes/v1/environments/env/agent-activity/wake",
      "https://127.0.0.1/v1/environments/env/agent-activity/wake",
      "https://[::1]/v1/environments/env/agent-activity/wake",
      "https://[::ffff:127.0.0.1]/v1/environments/env/agent-activity/wake",
      "https://198.18.0.80/v1/environments/env/agent-activity/wake",
    ]) {
      const failure = yield* Effect.flip(client.post(url));
      expect(failure.reason._tag).toBe("InvalidUrlError");
    }
  }).pipe(Effect.scoped),
);

it.effect(
  "validates generated RelayApi HttpApiClient requests after baseUrl is prepended and reaches DNS lookup",
  () =>
    Effect.gen(function* () {
      const lookedUp: Array<string> = [];
      const relayClient = yield* makeRelayEnvironmentClient({
        url: RelayHttpTransport.OFFICIAL_RELAY_ORIGIN,
        environmentCredential: "env-cred",
      }).pipe(
        Effect.provide(
          RelayHttpTransport.makeRelayHttpClientLayer({
            allowOfficialRelayFakeIp: false,
            dnsLookup: (hostname, _opts, cb) => {
              lookedUp.push(hostname);
              cb(null, [{ address: "198.18.0.80", family: 4 }]);
            },
          }),
        ),
      );
      const failure = yield* Effect.flip(
        relayClient.server.wakeHeldHooks({
          params: { environmentId: EnvironmentId.make("env-1") },
        }),
      );
      expect(lookedUp).toEqual(["relay.t3.codes"]);
      expect(failure._tag).toBe("HttpClientError");
      if (failure._tag === "HttpClientError") {
        expect(failure.reason._tag).toBe("TransportError");
        const cause = failure.reason.cause as { readonly code?: string } | undefined;
        expect(cause?.code).toBe(RelayHttpTransport.RELAY_FAKE_IP_BLOCKED_CODE);
      }
    }),
);

it.effect("only enables Fake-IP opt-in when T3CODE_RELAY_ALLOW_FAKE_IP is literal 'true'", () =>
  Effect.gen(function* () {
    const parse = (value?: string) =>
      RelayHttpTransport.allowOfficialRelayFakeIpConfig.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env:
                value === undefined ? {} : { [RelayHttpTransport.RELAY_ALLOW_FAKE_IP_ENV]: value },
            }),
          ),
        ),
      );
    expect(yield* parse(undefined)).toBe(false);
    expect(yield* parse("1")).toBe(false);
    expect(yield* parse("yes")).toBe(false);
    expect(yield* parse("on")).toBe(false);
    expect(yield* parse(" true")).toBe(false);
    expect(yield* parse("true ")).toBe(false);
    expect(yield* parse("\ttrue\n")).toBe(false);
    expect(yield* parse("TRUE")).toBe(false);
    expect(yield* parse("true")).toBe(true);
  }),
);
