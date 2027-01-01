import { expect, it } from "@effect/vitest";
import {
  CONNECT_NOISE_KEY_PATH,
  CONNECT_NOISE_PATH,
  EnvironmentId,
  connectDeviceVerificationCode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

import { CloudSession, NoiseConnections } from "../platform/capabilities.ts";
import { ManagedRelayClient, ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { makeEncryptedRelay } from "./encryptedRelay.ts";

const environmentId = EnvironmentId.make("test-host");
const key = new Uint8Array(32).fill(7);
const publicLink = `t3noise://pair#env=${environmentId}&pin=${Base64Url.encode(key)}`;
const verificationCode = connectDeviceVerificationCode("test-device");

it.effect("probes a direct endpoint without minting and opens Noise against its address", () =>
  Effect.gen(function* () {
    const otherKey = new Uint8Array(32).fill(9);
    const otherPublicLink = `t3noise://pair#env=${environmentId}&pin=${Base64Url.encode(otherKey)}`;
    let savedKey: string | null = Base64Url.encode(key);
    let compatibility = false;
    let signedIn = false;
    let mintCalls = 0;
    let wsUrl: string | null = null;
    const website = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(globalThis, "fetch")),
      (mock) => Effect.sync(() => mock.mockRestore()),
    );
    const socket = () => {
      const target = new EventTarget();
      let messages = 0;
      return Object.assign(target, {
        readyState: 1,
        send() {
          const data =
            messages++ === 0
              ? new Uint8Array(32)
              : new TextEncoder().encode(JSON.stringify({ status: "pending", verificationCode }));
          target.dispatchEvent(new MessageEvent("message", { data }));
        },
        close() {},
      });
    };
    const { layer } = makeEncryptedRelay({
      enabled: () => true,
      storage: Effect.succeed({
        getItem: () => Effect.succeed(null),
        setItem: () => Effect.void,
      }),
      automatic: Effect.succeed({
        storage: {
          getItem: () => Effect.sync(() => savedKey),
          setItem: (_id, value) =>
            Effect.sync(() => {
              savedKey = value;
            }),
        },
        allowCompatibility: Effect.sync(() => compatibility),
      }),
      loadPeer: Effect.succeed(() => ({
        write: (bytes) => bytes,
        read: (bytes) => bytes,
        release() {},
      })),
    });
    const dependencies = Layer.mergeAll(
      Layer.mock(CloudSession)({
        identity: Effect.sync(() =>
          signedIn ? Option.some({ accountId: "account-1" }) : Option.none(),
        ),
        clerkToken: Effect.succeed("token"),
      }),
      Layer.mock(ManagedRelayClient)({
        relayUrl: "https://relay.test",
        connectEnvironment: () =>
          Effect.sync(() => {
            mintCalls += 1;
            return {
              environmentId,
              credential: "bootstrap",
              expiresAt: "2026-11-28T00:00:00Z",
              endpoint: {
                httpBaseUrl: "https://host.test",
                wsBaseUrl: "wss://host.test",
                providerKind: "cloudflare_tunnel",
              },
            };
          }),
      }),
      Layer.mock(ManagedRelayDpopSigner)({
        createProof: () => Effect.succeed("proof"),
        thumbprint: Effect.succeed("test-device"),
      }),
      Layer.succeed(Socket.WebSocketConstructor, (url: string) => {
        wsUrl = url;
        return socket();
      }),
    );
    const noise = yield* NoiseConnections.pipe(
      Effect.provide(layer.pipe(Layer.provide(dependencies))),
    );
    const httpBaseUrl = "http://192.168.0.9:3773";
    const endpoint = { httpBaseUrl, wsBaseUrl: "ws://192.168.0.9:3773" };
    const probe = () => noise.probeDirectEndpoint!(environmentId, httpBaseUrl);

    website.mockImplementation(async () => new Response(null, { status: 404 }));
    expect(yield* probe()).toBe("unprepared");
    website.mockImplementation(async () => new Response(publicLink));
    expect(yield* probe()).toBe("ready");
    website.mockImplementation(async () => new Response(otherPublicLink));
    expect(yield* probe()).toBe("refused");
    savedKey = null;
    website.mockClear();
    website.mockImplementation(async () => new Response(publicLink));
    expect(yield* probe()).toBe("unprepared");
    compatibility = true;
    expect(yield* probe()).toBe("compatibility");
    expect(website).not.toHaveBeenCalled();
    website.mockImplementation(async () => new Response(null, { status: 404 }));
    compatibility = false;
    expect(yield* probe()).toBe("unprepared");
    expect(mintCalls).toBe(0);

    // An unpinned plain HTTP address never discovers a key, so openRelay mints nothing and
    // stays retryable rather than blocking the environment's other routes.
    expect(yield* Effect.flip(noise.openRelay!(environmentId, endpoint))).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "endpoint-unavailable",
    });
    compatibility = true;
    expect(yield* noise.openRelay!(environmentId, endpoint).pipe(Effect.scoped)).toBeNull();
    expect(mintCalls).toBe(0);
    expect(savedKey).toBeNull();

    savedKey = Base64Url.encode(key);
    compatibility = false;
    website.mockClear();
    expect(yield* Effect.flip(noise.openRelay!(environmentId, endpoint))).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "session-pending",
    });
    expect(mintCalls).toBe(0);
    signedIn = true;
    expect(yield* Effect.flip(noise.openRelay!(environmentId, endpoint))).toMatchObject({
      reason: "approval-pending",
    });
    expect(mintCalls).toBe(1);
    expect(wsUrl).toBe("ws://192.168.0.9:3773" + CONNECT_NOISE_PATH);
    expect(website).not.toHaveBeenCalled();
  }),
);

it.effect("only permits compatibility for a legacy response before any host key is saved", () =>
  Effect.gen(function* () {
    let compatibility = false;
    let savedKey: string | null = null;
    let hostAuthenticates = true;
    const website = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(globalThis, "fetch")),
      (mock) => Effect.sync(() => mock.mockRestore()),
    );
    const { layer } = makeEncryptedRelay({
      enabled: () => true,
      storage: Effect.succeed({
        getItem: () => Effect.succeed(null),
        setItem: () => Effect.void,
      }),
      automatic: Effect.succeed({
        storage: {
          getItem: () => Effect.sync(() => savedKey),
          setItem: (_id, value) =>
            Effect.sync(() => {
              savedKey = value;
            }),
        },
        allowCompatibility: Effect.sync(() => compatibility),
      }),
      loadPeer: Effect.succeed((id, discovered) => {
        expect(id).toBe(environmentId);
        expect(discovered).toEqual(key);
        return {
          write: (bytes) => bytes,
          read: (bytes) => {
            if (!hostAuthenticates) throw new Error("Wrong host key");
            return bytes;
          },
          release() {},
        };
      }),
    });
    const dependencies = Layer.mergeAll(
      Layer.mock(CloudSession)({
        identity: Effect.succeedSome({ accountId: "account-1" }),
        clerkToken: Effect.succeed("token"),
      }),
      Layer.mock(ManagedRelayClient)({
        relayUrl: "https://relay.test",
        connectEnvironment: () =>
          Effect.succeed({
            environmentId,
            credential: "bootstrap",
            expiresAt: "2026-11-28T00:00:00Z",
            endpoint: {
              httpBaseUrl: "https://host.test",
              wsBaseUrl: "wss://host.test",
              providerKind: "cloudflare_tunnel",
            },
          }),
      }),
      Layer.mock(ManagedRelayDpopSigner)({
        createProof: () => Effect.succeed("proof"),
        thumbprint: Effect.succeed("test-device"),
      }),
      Layer.succeed(Socket.WebSocketConstructor, () => {
        const target = new EventTarget();
        let messages = 0;
        return Object.assign(target, {
          readyState: 1,
          send() {
            const data =
              messages++ === 0
                ? new Uint8Array(32)
                : new TextEncoder().encode(JSON.stringify({ status: "pending", verificationCode }));
            target.dispatchEvent(new MessageEvent("message", { data }));
          },
          close() {},
        });
      }),
    );
    const noise = yield* NoiseConnections.pipe(
      Effect.provide(layer.pipe(Layer.provide(dependencies))),
    );
    const connect = () => noise.openRelay!(environmentId).pipe(Effect.scoped);

    website.mockImplementation(async () => new Response(null, { status: 404 }));
    expect(yield* Effect.flip(connect())).toMatchObject({ reason: "configuration" });
    compatibility = true;
    expect(yield* connect()).toBeNull();
    website.mockImplementation(
      async () =>
        new Response("<!doctype html>", {
          headers: { "Content-Type": "text/html" },
        }),
    );
    expect(yield* connect()).toBeNull();
    website.mockImplementation(async () => new Response(null, { status: 502 }));
    expect(yield* Effect.flip(connect())).toMatchObject({ reason: "transport" });
    website.mockImplementation(
      async () => new Response(publicLink.replace("test-host", "other-host")),
    );
    expect(yield* Effect.flip(connect())).toMatchObject({ reason: "configuration" });
    expect(savedKey).toBeNull();

    website.mockImplementation(async (request, init) => {
      expect(String(request)).toBe("https://host.test" + CONNECT_NOISE_KEY_PATH);
      expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
      return new Response(publicLink);
    });
    expect(yield* Effect.flip(connect())).toMatchObject({
      reason: "approval-pending",
      verificationCode,
    });
    expect(savedKey).toBe(Base64Url.encode(key));
    website.mockClear();
    hostAuthenticates = false;
    expect(yield* Effect.flip(connect())).toMatchObject({ reason: "authentication" });
    expect(website).not.toHaveBeenCalled();
  }),
);
