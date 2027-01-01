import { EnvironmentId } from "@t3tools/contracts";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Connectivity from "../connection/connectivity.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { ConnectionTransientError } from "../connection/model.ts";
import { CloudSession } from "../platform/capabilities.ts";
import * as Discovery from "./discovery.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";

function layerManagedRelayTest(
  fetchFn: typeof globalThis.fetch,
  relayUrl = "https://relay.example.test",
  accessTokenStore?: ManagedRelay.ManagedRelayAccessTokenStore,
  additionalRelays?: ManagedRelay.ManagedRelayClientLayerOptions["additionalRelays"],
  rememberEnvironmentSource?: ManagedRelay.ManagedRelayClientLayerOptions["rememberEnvironmentSource"],
) {
  const layerHttpClient = RpcHttp.layerRemoteHttpClient(fetchFn);
  const layerSigner = Layer.succeed(
    ManagedRelay.ManagedRelayDpopSigner,
    ManagedRelay.ManagedRelayDpopSigner.of({
      thumbprint: Effect.succeed("client-thumbprint"),
      createProof: (input: ManagedRelay.ManagedRelayDpopProofInput) =>
        Effect.succeed(`proof:${input.url}`),
    }),
  );
  return ManagedRelay.layer({
    relayUrl,
    clientId: "t3-mobile",
    ...(accessTokenStore ? { accessTokenStore } : {}),
    ...(additionalRelays ? { additionalRelays } : {}),
    ...(rememberEnvironmentSource ? { rememberEnvironmentSource } : {}),
  }).pipe(Layer.provide(layerSigner), Layer.provide(layerHttpClient));
}

function clerkToken(subject: string, nonce: string): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "RS256" })}.${encode({ sub: subject, nonce })}.c2lnbmF0dXJl`;
}

describe("ManagedRelayClient", () => {
  it.effect("rejects unsafe relay URLs before sending credentials", () => {
    let requestCount = 0;
    const fetchFn = (() => {
      requestCount += 1;
      return Promise.resolve(Response.json({}));
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const error = yield* relayClient
        .listEnvironments({ clerkToken: "clerk-token" })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "ManagedRelayUrlInvalidError",
        relayUrl: "http://relay.example.test",
        message: "Relay URL must be a secure absolute HTTPS origin.",
      });
      expect(requestCount).toBe(0);
    }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, "http://relay.example.test")));
  });

  it.effect("uses a cached token while another scope waits for an exchange", () => {
    const exchangeStarted = Promise.withResolvers<void>();
    const releaseExchange = Promise.withResolvers<void>();
    let tokenExchangeCount = 0;
    const statusTokens: Array<string | null> = [];
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [
      {
        accountId: "user-1",
        clientId: "t3-mobile",
        relayUrl: "https://relay.example.test",
        thumbprint: "client-thumbprint",
        scopes: [RelayEnvironmentStatusScope],
        accessToken: "cached-status-token",
        expiresAtMillis: Number.MAX_SAFE_INTEGER,
      },
    ];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input, init) => {
      if (String(input).endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        exchangeStarted.resolve();
        return releaseExchange.promise.then(() =>
          Response.json({
            access_token: "expanded-scope-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: `${RelayEnvironmentStatusScope} ${RelayEnvironmentConnectScope}`,
          }),
        );
      }
      statusTokens.push(new Headers(init?.headers).get("authorization"));
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-09-04T00:00:00.000Z",
        }),
      );
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const statusInput = {
        clerkToken: clerkToken("user-1", "session-1"),
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      } as const;
      const expandedScopeInput = {
        ...statusInput,
        scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
      } as const;
      const firstMiss = yield* relayClient
        .getEnvironmentStatus(expandedScopeInput)
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => exchangeStarted.promise);
      const secondMiss = yield* relayClient
        .getEnvironmentStatus(expandedScopeInput)
        .pipe(Effect.forkChild);

      const status = yield* relayClient.getEnvironmentStatus(statusInput);
      expect(status.status).toBe("online");
      expect(statusTokens).toEqual(["DPoP cached-status-token"]);

      releaseExchange.resolve();
      yield* Fiber.join(firstMiss);
      yield* Fiber.join(secondMiss);
      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens.map((token) => token.accessToken)).toEqual([
        "cached-status-token",
        "expanded-scope-token",
      ]);
      yield* relayClient.resetTokenCache;
      expect(persistedTokens).toEqual([]);
      yield* relayClient.getEnvironmentStatus(expandedScopeInput);
      expect(tokenExchangeCount).toBe(2);
    }).pipe(
      Effect.ensuring(Effect.sync(() => releaseExchange.resolve())),
      Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)),
    );
  });

  it.effect("renews a DPoP token before expiry instead of waiting for a rejection", () => {
    let tokenExchangeCount = 0;
    const fetchFn = ((input) => {
      const url = String(input);
      if (url.endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        return Promise.resolve(
          Response.json({
            access_token: `relay-token-${tokenExchangeCount}`,
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: tokenExchangeCount === 1 ? 20 : 1_800,
            scope: RelayEnvironmentStatusScope,
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-06-05T20:00:00.000Z",
        }),
      );
    }) satisfies typeof globalThis.fetch;
    const statusInput = {
      clerkToken: clerkToken("user-1", "session-1"),
      scopes: [RelayEnvironmentStatusScope],
      environmentId: EnvironmentId.make("env-1"),
    } as const;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      yield* relayClient.getEnvironmentStatus(statusInput);
      expect(tokenExchangeCount).toBe(1);
      // The first token is still valid for 20 s, inside the renewal window.
      yield* relayClient.getEnvironmentStatus(statusInput);
      expect(tokenExchangeCount).toBe(2);
    }).pipe(Effect.provide(layerManagedRelayTest(fetchFn)));
  });

  it.effect("reuses a persisted token across runtimes and Clerk session token rotation", () => {
    let tokenExchangeCount = 0;
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input) => {
      const url = String(input);
      if (url.endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        return Promise.resolve(
          Response.json({
            access_token: "persisted-relay-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: RelayEnvironmentStatusScope,
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-06-05T20:00:00.000Z",
          descriptor: {
            environmentId: "env-1",
            label: "Desktop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        }),
      );
    }) satisfies typeof globalThis.fetch;
    const statusInput = (token: string) =>
      ({
        clerkToken: token,
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      }) as const;

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const relayClient = yield* ManagedRelay.ManagedRelayClient;
        yield* relayClient.getEnvironmentStatus(statusInput(clerkToken("user-1", "session-1")));
      }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));

      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens).toHaveLength(1);

      yield* Effect.gen(function* () {
        const relayClient = yield* ManagedRelay.ManagedRelayClient;
        yield* relayClient.getEnvironmentStatus(statusInput(clerkToken("user-1", "session-2")));
      }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));

      expect(tokenExchangeCount).toBe(1);
    });
  });

  it.effect("refreshes a persisted DPoP token once when the relay rejects it", () => {
    let tokenExchangeCount = 0;
    const statusTokens: Array<string | null> = [];
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [
      {
        accountId: "user-1",
        clientId: "t3-mobile",
        relayUrl: "https://relay.example.test",
        thumbprint: "client-thumbprint",
        scopes: [RelayEnvironmentStatusScope],
        accessToken: "stale-relay-token",
        expiresAtMillis: Number.MAX_SAFE_INTEGER,
      },
    ];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        return Promise.resolve(
          Response.json({
            access_token: "fresh-relay-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: RelayEnvironmentStatusScope,
          }),
        );
      }

      const authorization = new Headers(init?.headers).get("authorization");
      statusTokens.push(authorization);
      if (authorization === "DPoP stale-relay-token") {
        return Promise.resolve(
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "trace-stale-token",
            },
            { status: 401 },
          ),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-06-05T20:00:00.000Z",
          descriptor: {
            environmentId: "env-1",
            label: "Desktop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        }),
      );
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const result = yield* relayClient.getEnvironmentStatus({
        clerkToken: clerkToken("user-1", "session-1"),
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      });

      expect(result.status).toBe("online");
      expect(statusTokens).toEqual(["DPoP stale-relay-token", "DPoP fresh-relay-token"]);
      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens).toMatchObject([
        {
          accessToken: "fresh-relay-token",
        },
      ]);
    }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));
  });

  it.effect(
    "skips resolving a Clerk token on connectEnvironment cache hits and resolves lazily on miss or rejection",
    () => {
      let tokenExchangeCount = 0;
      let clerkResolveCount = 0;
      let rejectCachedOnce = false;
      const connectTokens: Array<string | null> = [];
      let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [
        {
          accountId: "user-1",
          clientId: "t3-mobile",
          relayUrl: "https://relay.example.test",
          thumbprint: "client-thumbprint",
          scopes: [RelayEnvironmentConnectScope],
          accessToken: "cached-connect-token",
          expiresAtMillis: Number.MAX_SAFE_INTEGER,
        },
      ];
      const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
        load: Effect.sync(() => persistedTokens),
        save: (entries) =>
          Effect.sync(() => {
            persistedTokens = entries;
          }),
        clear: Effect.sync(() => {
          persistedTokens = [];
        }),
      };
      const fetchFn = ((input, init) => {
        const url = String(input);
        if (url.endsWith("/v1/client/dpop-token")) {
          tokenExchangeCount += 1;
          return Promise.resolve(
            Response.json({
              access_token: `fresh-connect-token-${tokenExchangeCount}`,
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "DPoP",
              expires_in: 1_800,
              scope: RelayEnvironmentConnectScope,
            }),
          );
        }
        const authorization = new Headers(init?.headers).get("authorization");
        connectTokens.push(authorization);
        if (rejectCachedOnce && authorization === "DPoP cached-connect-token") {
          rejectCachedOnce = false;
          return Promise.resolve(
            Response.json(
              {
                _tag: "RelayAuthInvalidError",
                code: "auth_invalid",
                reason: "invalid_bearer",
                traceId: "trace-stale-connect-token",
              },
              { status: 401 },
            ),
          );
        }
        return Promise.resolve(
          Response.json({
            environmentId: "env-1",
            endpoint: {
              httpBaseUrl: "https://desktop.example.test/",
              wsBaseUrl: "wss://desktop.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            credential: "bootstrap-credential",
            expiresAt: "2026-06-05T20:05:00.000Z",
          }),
        );
      }) satisfies typeof globalThis.fetch;

      return Effect.gen(function* () {
        const relayClient = yield* ManagedRelay.ManagedRelayClient;
        const resolveClerkToken = (subject: string) =>
          Effect.sync(() => {
            clerkResolveCount += 1;
            return clerkToken(subject, `session-${clerkResolveCount}`);
          });

        // Cache hit: never resolves a Clerk token.
        yield* relayClient.connectEnvironment({
          accountId: "user-1",
          resolveClerkToken: resolveClerkToken("user-1"),
          scopes: [RelayEnvironmentConnectScope],
          environmentId: EnvironmentId.make("env-1"),
        });
        expect(clerkResolveCount).toBe(0);
        expect(tokenExchangeCount).toBe(0);

        // Rejected cached token: invalidates cache, lazily resolves Clerk token once, and refreshes.
        rejectCachedOnce = true;
        yield* relayClient.connectEnvironment({
          accountId: "user-1",
          resolveClerkToken: resolveClerkToken("user-1"),
          scopes: [RelayEnvironmentConnectScope],
          environmentId: EnvironmentId.make("env-1"),
        });
        expect(clerkResolveCount).toBe(1);
        expect(tokenExchangeCount).toBe(1);
        expect(connectTokens).toEqual([
          "DPoP cached-connect-token",
          "DPoP cached-connect-token",
          "DPoP fresh-connect-token-1",
        ]);

        // Mismatched subject token on cache miss must not be cached under the requested accountId.
        yield* relayClient.connectEnvironment({
          accountId: "user-2",
          resolveClerkToken: resolveClerkToken("user-1"),
          scopes: [RelayEnvironmentConnectScope],
          environmentId: EnvironmentId.make("env-1"),
        });
        expect(clerkResolveCount).toBe(2);
        expect(tokenExchangeCount).toBe(2);
        expect(persistedTokens.map((entry) => entry.accountId)).toEqual(["user-1"]);
      }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));
    },
  );
});

describe("multiple managed relays", () => {
  const primary = "https://primary.test";
  const backup = "https://backup.test";
  const environmentId = EnvironmentId.make("shared");
  const accountId = "personal";
  const input = {
    clerkToken: clerkToken(accountId, primary),
    environmentId,
    scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
  } as const;

  function setup(
    rememberEnvironmentSource?: ManagedRelay.ManagedRelayClientLayerOptions["rememberEnvironmentSource"],
  ) {
    const mints: string[] = [];
    const listings: string[] = [];
    const exchanges: string[] = [];
    const errors: string[] = [];
    const offline = new Set<string>();
    const failMint = new Set<string>();
    const unlinked = new Set<string>();
    const fetchFn: typeof fetch = async (target, init) => {
      const { origin, pathname } = new URL(String(target));
      const subject = clerkToken(accountId, origin);
      const authorization = new Headers(init?.headers).get("authorization");
      if (init?.redirect !== "error" || init.credentials !== "omit") errors.push("unsafe fetch");
      const record = {
        environmentId,
        label: origin,
        linkedAt: "2026-06-01T00:00:00.000Z",
        endpoint: {
          httpBaseUrl: origin + "/host",
          wsBaseUrl: origin.replace("https:", "wss:") + "/ws",
          providerKind: "cloudflare_tunnel",
        },
      };
      if (pathname === "/v1/environments") {
        listings.push(origin);
        if (authorization !== "Bearer " + subject) errors.push("wrong subject");
        return Response.json({ environments: unlinked.has(origin) ? [] : [record] });
      }
      if (pathname.endsWith("/dpop-token")) {
        const payload = new URLSearchParams(await new Response(init?.body).text());
        if (payload.get("subject_token") !== subject || payload.get("resource") !== origin)
          errors.push("wrong exchange");
        exchanges.push(origin);
        return Response.json({
          access_token: "access-" + origin,
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 1_800,
          scope: payload.get("scope"),
        });
      }
      if (authorization !== "DPoP access-" + origin) errors.push("wrong access token");
      if (pathname.endsWith("/status")) {
        return Response.json({
          ...record,
          status: offline.has(origin) ? "offline" : "online",
          checkedAt: record.linkedAt,
        });
      }
      mints.push(origin);
      if (failMint.has(origin)) return new Response(null, { status: 503 });
      return Response.json({ ...record, credential: origin, expiresAt: record.linkedAt });
    };
    const layer = layerManagedRelayTest(
      fetchFn,
      primary,
      undefined,
      () => [
        {
          relayUrl: backup,
          accountId,
          resolveClerkToken: Effect.succeed(clerkToken(accountId, backup)),
        },
        { relayUrl: backup + "/", accountId, resolveClerkToken: Effect.die("duplicate") },
        { relayUrl: "http://insecure.test", accountId, resolveClerkToken: Effect.die("unsafe") },
      ],
      rememberEnvironmentSource,
    );
    return { layer, mints, listings, exchanges, errors, offline, failMint, unlinked };
  }

  it.effect(
    "keeps the active endpoint and credentials together when an offline duplicate has a live backup",
    () => {
      const test = setup();
      test.offline.add(primary);
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        yield* client.listEnvironments({ clerkToken: input.clerkToken, primaryOnly: true });
        expect(test.listings).toEqual([primary]);
        const listing = yield* client.discoverEnvironments!({
          accountId,
          clerkToken: input.clerkToken,
        });
        expect(listing.complete).toBe(true);
        expect(listing.environments).toHaveLength(1);
        const result = yield* listing.status(listing.environments[0]!, input.scopes);
        expect(result.environment.label).toBe(backup);
        expect(result.status.endpoint).toEqual(result.environment.endpoint);
        expect(result.status.status).toBe("online");
        yield* client.connectEnvironment(input);
        expect(test.mints).toEqual([backup]);
        expect(test.exchanges).toEqual([primary, backup]);
        test.offline.add(backup);
        expect((yield* client.getEnvironmentStatus(input)).status).toBe("offline");
        expect(test.errors).toEqual([]);
      }).pipe(Effect.provide(test.layer));
    },
  );

  it.effect(
    "serializes concurrent mints per environment, tries the next issuer on failure and remembers it",
    () => {
      const test = setup();
      test.failMint.add(primary);
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        expect(yield* client.listEnvironments(input)).toHaveLength(1);
        const connect = client.connectEnvironment(input);
        yield* Effect.all([connect, connect], {
          concurrency: "unbounded",
        });
        expect(test.mints).toEqual([primary, backup, backup]);
        yield* client.resetTokenCache;
        test.failMint.clear();
        yield* client.connectEnvironment(input);
        expect(test.mints).toEqual([primary, backup, backup, primary]);
        expect(test.exchanges).toEqual([primary, backup, primary]);
        expect(test.errors).toEqual([]);
      }).pipe(Effect.provide(test.layer));
    },
  );

  it.effect(
    "uses a backup when the primary token is unavailable without declaring missing links removed",
    () => {
      let writes = 0;
      const test = setup(() =>
        ++writes === 1
          ? Effect.fail(
              new ConnectionTransientError({ reason: "network", detail: "store offline" }),
            )
          : Effect.void,
      );
      return Effect.gen(function* () {
        const client = yield* ManagedRelay.ManagedRelayClient;
        const discovery = yield* Discovery.make().pipe(
          Effect.provide(
            Layer.merge(
              Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.empty }),
              ConnectionWakeups.layer({ changes: Stream.empty }),
            ),
          ),
          Effect.provideService(CloudSession, {
            identity: Effect.succeedSome({ accountId }),
            clerkToken: Effect.fail(
              new ConnectionTransientError({ reason: "network", detail: "offline" }),
            ),
          }),
        );
        yield* discovery.refresh;
        const state = yield* SubscriptionRef.get(discovery.state);
        expect(Discovery.relayEnvironmentRegistration(state, "elsewhere")).toBe("unknown");
        expect(state.environments.get(environmentId)).toMatchObject({
          availability: "online",
          environment: { label: backup },
        });
        const connect = client.connectEnvironment({
          accountId,
          resolveClerkToken: Effect.fail("offline" as const),
          environmentId,
          scopes: [RelayEnvironmentConnectScope],
        });
        expect(yield* Effect.isFailure(connect)).toBe(true);
        const connected = yield* connect;
        expect(writes).toBe(2);
        expect(connected.credential).toBe(backup);
        expect(test.mints).toEqual([backup, backup]);
        expect(
          client.canReuseEnvironmentToken!(accountId, environmentId, connected.relaySource!),
        ).toBe(true);
        test.unlinked.add(backup);
        yield* client.listEnvironments(input);
        expect(
          client.canReuseEnvironmentToken!(accountId, environmentId, connected.relaySource!),
        ).toBe(false);
        expect(client.environmentSource!(accountId, environmentId)).toBe(connected.relaySource);
        expect(client.environmentSource!("other", environmentId)).toBeUndefined();
        expect((yield* client.connectEnvironment(input)).credential).toBe(primary);
        expect(client.environmentSource!(accountId, environmentId)).toBe(
          JSON.stringify([primary, accountId]),
        );
        yield* client.resetTokenCache;
        expect(client.environmentSource!(accountId, environmentId)).toBeUndefined();
        expect(test.errors).toEqual([]);
      }).pipe(Effect.provide(test.layer));
    },
  );
});
