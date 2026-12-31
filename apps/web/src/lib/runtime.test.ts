import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
// Load the runtime's module graph once at collection, outside the per-test timeout;
// each case re-evaluates it from that cache after vi.resetModules().
import "./runtime";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("web runtime tracing", () => {
  it("keeps user tracing without exporting to configured legacy relay collectors", async () => {
    vi.resetModules();
    vi.stubEnv("T3CODE_TELEMETRY_ENABLED", "true");
    vi.stubEnv("T3CODE_OTEL_SDK_DISABLED", "false");
    vi.stubEnv("OTEL_SDK_DISABLED", "false");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay-test");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    vi.stubGlobal("window", {});
    const listUrl = "https://relay.example.test/v1/environments";
    const fetchFn = vi.fn<typeof fetch>(async (input) =>
      String(input) === listUrl
        ? Response.json({ environments: [] })
        : new Response(null, { status: 202 }),
    );
    vi.stubGlobal("fetch", fetchFn);
    const { runtime: freshRuntime } = await import("./runtime");
    const { ManagedRelay } = await import("@t3tools/client-runtime/relay");
    const { setDelegate } = await import("../observability/clientTracer");
    const userSpans: Array<string> = [];

    try {
      expect(
        await freshRuntime.runPromise(
          ManagedRelay.ManagedRelayClient.pipe(
            Effect.flatMap((client) => client.listEnvironments({ clerkToken: "test-token" })),
          ),
        ),
      ).toEqual([]);

      setDelegate(
        Tracer.make({
          span(options) {
            userSpans.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        }),
      );
      await freshRuntime.runPromise(Effect.void.pipe(Effect.withSpan("user.work")));
      expect(userSpans).toEqual(["user.work"]);
    } finally {
      setDelegate(null);
      await freshRuntime.dispose();
    }

    expect(fetchFn.mock.calls.map(([input]) => String(input))).toEqual([listUrl]);
  });
});

it("keeps official and personal relay credentials on their own origins across sign-in and removal", async () => {
  vi.resetModules();
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
  vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
  const official = "https://official.example.test";
  vi.stubEnv("VITE_T3CODE_RELAY_URL", official);
  const values = new Map<string, string>();
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
    location: { reload: vi.fn() },
  });
  const first = "https://one.example.test";
  const second = "https://two.example.test";
  const refreshToken = (origin: string) => `pr_${(origin === first ? "a" : "b").repeat(64)}`;
  const accessToken = (origin: string) =>
    `eyJhbGciOiJFZERTQSJ9.${btoa(JSON.stringify({ iss: origin, sub: "personal" })).replaceAll("=", "")}.c2ln`;
  const request = vi.fn<typeof fetch>(async (url) => {
    const { origin, pathname } = new URL(String(url));
    switch (pathname) {
      case "/v1/personal/login":
        return Response.json({
          accountId: "personal",
          refreshToken: refreshToken(origin),
          fcmProjectId: null,
        });
      case "/v1/personal/refresh":
        return Response.json({ accessToken: accessToken(origin) });
      case "/v1/environments":
        return Response.json({ environments: [] });
      default:
        throw new Error("offline");
    }
  });
  vi.stubGlobal("fetch", request);
  const original = await import("../cloud/personalRelay");
  await original.signInPersonalRelay(first, "master-key-1", "account-1");
  vi.resetModules();
  const added = await import("../cloud/personalRelay");
  await expect(added.signInPersonalRelay(first + "/", "duplicate", "account-1")).rejects.toThrow();
  await added.signInPersonalRelay(second, "master-key-2", "account-1");
  expect([...values.values()].join("")).not.toContain("master-key");
  vi.resetModules();
  const personal = await import("../cloud/personalRelay");
  const config = await import("../cloud/publicConfig");
  expect(config.hasCloudPublicConfig()).toBe(true);
  expect(config.resolveCloudPublicConfig().relayUrl).toBe(official);
  expect(personal.primaryPersonalRelay).toBeNull();
  expect(personal.relayStorageKey("catalog")).not.toBe(original.relayStorageKey("catalog"));
  const { runtime } = await import("./runtime");
  const { ManagedRelay } = await import("@t3tools/client-runtime/relay");
  try {
    await runtime.runPromise(
      ManagedRelay.ManagedRelayClient.pipe(
        Effect.flatMap((client) => client.listEnvironments({ clerkToken: "official-token" })),
      ),
    );
    await personal.signOutPersonalRelay(first);
    const calls = request.mock.calls.map(([url, init]) => {
      expect(init?.redirect).toBe("error");
      expect(init?.credentials).toBe("omit");
      return [String(url), new Headers(init?.headers).get("authorization")];
    });
    expect(calls.toSorted()).toEqual(
      [
        [`${first}/v1/personal/login`, "Bearer master-key-1"],
        [`${second}/v1/personal/login`, "Bearer master-key-2"],
        [`${first}/v1/personal/refresh`, `Bearer ${refreshToken(first)}`],
        [`${second}/v1/personal/refresh`, `Bearer ${refreshToken(second)}`],
        [`${first}/v1/environments`, `Bearer ${accessToken(first)}`],
        [`${second}/v1/environments`, `Bearer ${accessToken(second)}`],
        [`${official}/v1/environments`, "Bearer official-token"],
        [`${first}/v1/personal/logout`, `Bearer ${refreshToken(first)}`],
      ].toSorted(),
    );
  } finally {
    await runtime.dispose();
  }

  vi.resetModules();
  const remaining = await import("../cloud/personalRelay");
  expect(remaining.personalRelays.map((entry) => entry.relayUrl)).toEqual([second]);
  expect(remaining.primaryPersonalRelay).toBeNull();
  remaining.changeOfficialRelayAccount(null);
  vi.resetModules();
  const personalOnly = await import("../cloud/personalRelay");
  expect(personalOnly.primaryPersonalRelay?.relayUrl).toBe(second);
  expect(await personalOnly.primaryPersonalRelay?.readClerkToken()).toBe(accessToken(second));
  await personalOnly.signOutPersonalRelay(second);
  expect(values.size).toBe(0);
});
