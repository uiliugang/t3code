import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import { __resetDesktopPrimaryBearerTokenCacheForTests } from "./desktopAuth";
import * as PrimaryEnvironmentHttpLayer from "./httpLayer";

function createSignal<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("primary environment HTTP layer", { concurrent: false }, () => {
  afterEach(() => {
    __resetDesktopPrimaryBearerTokenCacheForTests();
    Reflect.deleteProperty(globalThis, "window");
    vi.unstubAllGlobals();
  });

  it.effect("uses cookie credentials for browser primary environments", () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          href: "http://127.0.0.1:3773/settings",
          origin: "http://127.0.0.1:3773",
        },
      },
    });

    return Effect.gen(function* () {
      yield* HttpClient.get("http://127.0.0.1:3773/api/auth/session");

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).toBe("include");
      expect(request.headers.get("authorization")).toBeNull();
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect("uses bearer auth without cookies for desktop-managed primaries", () => {
    const requested = createSignal<void>();
    const bearerToken = createSignal<string>();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app" },
        desktopBridge: {
          getLocalEnvironmentBootstrap: () => ({
            label: "Local environment",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            bootstrapToken: "desktop-bootstrap-token",
          }),
          getLocalEnvironmentBearerToken: () => {
            requested.resolve(undefined);
            return bearerToken.promise;
          },
        } as unknown as DesktopBridge,
      },
    });

    return Effect.gen(function* () {
      const requestFiber = yield* HttpClient.get(
        "http://127.0.0.1:3773/api/connect/link-state",
      ).pipe(Effect.forkChild);
      yield* Effect.promise(() => requested.promise);
      expect(fetchMock).not.toHaveBeenCalled();
      bearerToken.resolve("desktop-bearer-token");
      yield* Fiber.join(requestFiber);

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).not.toBe("include");
      expect(request.headers.get("authorization")).toBe("Bearer desktop-bearer-token");
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect("refreshes a rejected bearer token once and retries the request", () => {
    const getToken = vi.fn(async (rejectedToken?: string) =>
      rejectedToken === "desktop-bearer-token-1"
        ? "desktop-bearer-token-2"
        : "desktop-bearer-token-1",
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Request(input, init).headers.get("authorization");
      if (authorization === "Bearer desktop-bearer-token-2") {
        return Response.json({ ok: true });
      }
      return new Response("unauthorized", { status: 401 });
    });
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app" },
        desktopBridge: {
          getLocalEnvironmentBearerToken: getToken,
          onLocalEnvironmentBearerTokenChanged: () => () => {},
        } as unknown as DesktopBridge,
      },
    });

    return Effect.gen(function* () {
      const response = yield* HttpClient.get("http://127.0.0.1:3773/api/connect/link-state");
      expect(response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const authorizations = fetchMock.mock.calls.map((call) =>
        new Request(call[0], call[1]).headers.get("authorization"),
      );
      expect(authorizations).toEqual([
        "Bearer desktop-bearer-token-1",
        "Bearer desktop-bearer-token-2",
      ]);
      expect(getToken.mock.calls).toEqual([[], ["desktop-bearer-token-1"]]);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect(
    "evicts a rejected bearer token for a streaming request without replaying its body",
    () => {
      const getToken = vi.fn(async (rejectedToken?: string) =>
        rejectedToken === "desktop-bearer-token-1"
          ? "desktop-bearer-token-2"
          : "desktop-bearer-token-1",
      );
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const authorization = new Request(input, init).headers.get("authorization");
        return authorization === "Bearer desktop-bearer-token-2"
          ? Response.json({ ok: true })
          : new Response("unauthorized", { status: 401 });
      });
      vi.stubGlobal("fetch", fetchMock);
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          location: { origin: "t3code://app" },
          desktopBridge: {
            getLocalEnvironmentBearerToken: getToken,
            onLocalEnvironmentBearerTokenChanged: () => () => {},
          } as unknown as DesktopBridge,
        },
      });

      return Effect.gen(function* () {
        const request = HttpClientRequest.post("http://127.0.0.1:3773/api/connect/stream").pipe(
          HttpClientRequest.bodyStream(Stream.make(new TextEncoder().encode("payload"))),
        );
        const response = yield* HttpClient.execute(request);
        expect(response.status).toBe(401);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(getToken.mock.calls).toEqual([[], ["desktop-bearer-token-1"]]);

        const next = yield* HttpClient.get("http://127.0.0.1:3773/api/connect/link-state");
        expect(next.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(
          fetchMock.mock.calls.map((call) =>
            new Request(call[0], call[1]).headers.get("authorization"),
          ),
        ).toEqual(["Bearer desktop-bearer-token-1", "Bearer desktop-bearer-token-2"]);
      }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
    },
  );

  it.effect("does not retry a 401 when the refreshed token is unchanged", () => {
    const getToken = vi.fn(async () => "desktop-bearer-token-1");
    const fetchMock = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app" },
        desktopBridge: {
          getLocalEnvironmentBearerToken: getToken,
          onLocalEnvironmentBearerTokenChanged: () => () => {},
        } as unknown as DesktopBridge,
      },
    });

    return Effect.gen(function* () {
      const response = yield* HttpClient.get("http://127.0.0.1:3773/api/connect/link-state");
      expect(response.status).toBe(401);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getToken.mock.calls).toEqual([[], ["desktop-bearer-token-1"]]);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });
});
