/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import * as Dpop from "./dpop";
import * as MobileRelay from "./mobileRelay";
import * as ManagedRelayLayer from "./managedRelayLayer";

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomBytesAsync: (byteCount: number) =>
    Promise.resolve(new Uint8Array(NodeCrypto.randomBytes(byteCount))),
  digest: (algorithm: string, data: Uint8Array) =>
    Promise.resolve(new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer),
}));

const secureStore = new Map<string, string>();
let failNextRead = false;
vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("./dpop.testing");
  const dpopKeys = createNodeDpopKeysModule();
  return { requireNativeModule: () => dpopKeys };
});

vi.mock("expo-secure-store", () => ({
  getItemAsync: (key: string) => {
    if (failNextRead) {
      failNextRead = false;
      return Promise.reject(new Error("keychain locked"));
    }
    return Promise.resolve(secureStore.get(key) ?? null);
  },
  setItemAsync: (key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    secureStore.delete(key);
    return Promise.resolve();
  },
}));

describe("managed relay DPoP signer", () => {
  it.effect("loads the proof key again after a failed read", () =>
    Effect.gen(function* () {
      const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
      failNextRead = true;
      yield* Effect.flip(signer.thumbprint);

      const thumbprint = yield* signer.thumbprint;
      assert.equal(yield* signer.thumbprint, thumbprint);
    }).pipe(
      Effect.provide(
        ManagedRelayLayer.layer("https://relay.example.test").pipe(
          Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Dpop.layer)),
        ),
      ),
    ),
  );
});

const expoFetch = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock("expo/fetch", () => ({ fetch: expoFetch }));

describe("mobile relay accounts", () => {
  const personal = {
    relayUrl: "https://first.example.test",
    accountId: "personal",
    refreshToken: "pr_" + "a".repeat(64),
    fcmProjectId: null,
  };
  const second = {
    ...personal,
    relayUrl: "https://second.example.test",
    refreshToken: "pr_" + "b".repeat(64),
  };

  it("keeps a legacy personal primary and refuses ambiguous saved issuers", () => {
    assert.deepEqual(MobileRelay.parseMobileRelays(JSON.stringify(personal)), {
      primary: personal.relayUrl,
      sessions: [personal],
    });
    const combined = { primary: null, sessions: [personal, second] };
    assert.deepEqual(MobileRelay.parseMobileRelays(JSON.stringify(combined)), combined);
    assert.isNull(
      MobileRelay.parseMobileRelays(
        JSON.stringify({ primary: null, sessions: [personal, personal] }),
      ),
    );
    assert.isNull(
      MobileRelay.parseMobileRelays(
        JSON.stringify({ primary: second.relayUrl, sessions: [personal] }),
      ),
    );
  });

  it.effect(
    "pins both personal tokens and the official account to their own origins without redirects",
    () =>
      Effect.gen(function* () {
        const official = "https://official.example.test";
        using _sessions = vi
          .spyOn(MobileRelay, "personalRelaySessions")
          .mockReturnValue([personal, second]);
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const token = (iss: string) =>
          `${encode({ alg: "RS256" })}.${encode({ sub: "personal", iss })}.c2ln`;
        const requests = new Map<string, string | null>();
        expoFetch.mockImplementation(async (input, init) => {
          const url = new URL(String(input));
          if (init?.redirect === "error" && init.credentials === "omit") {
            requests.set(url.href, new Headers(init.headers).get("authorization"));
          }
          return url.pathname.endsWith("/refresh")
            ? Response.json({ accessToken: token(url.origin) })
            : Response.json({ environments: [] });
        });
        const client = yield* ManagedRelay.ManagedRelayClient.pipe(
          Effect.provide(
            ManagedRelayLayer.layer(official).pipe(
              Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Dpop.layer)),
            ),
          ),
        );
        yield* client.listEnvironments({ clerkToken: "official" });
        assert.deepEqual(
          requests,
          new Map([
            [official + "/v1/environments", "Bearer official"],
            ...[personal, second].flatMap(({ relayUrl, refreshToken }) => [
              [relayUrl + "/v1/personal/refresh", "Bearer " + refreshToken] as const,
              [relayUrl + "/v1/environments", "Bearer " + token(relayUrl)] as const,
            ]),
          ]),
        );
      }),
  );
});
