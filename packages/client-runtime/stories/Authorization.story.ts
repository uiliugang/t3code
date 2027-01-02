import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { BearerConnectionTarget, RelayConnectionTarget } from "../src/connection/model.ts";
import { fakeClerkToken } from "../testkit/FakePlatform.ts";
import type { StoryStep } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
  it.effect("enforces address-class authorization timeouts (3s LAN vs 10s tailnet and SSH)", () => {
    const lan = Story.Host.define("env-auth-lan", {
      label: "LAN Auth Box",
      httpBaseUrl: "http://192.168.1.90:3773",
    });
    const tailnet = Story.Host.define("env-auth-tail", {
      label: "Tailnet Auth Box",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    const sshLoopback = Story.Host.define("env-ssh-loopback", {
      label: "SSH Loopback",
      httpBaseUrl: "http://127.0.0.1:4010",
    });

    return Story.make({
      name: "address-class-auth-timeouts",
      hosts: [lan, tailnet, sshLoopback],
    })(
      Story.Host.setHttpSilent(lan, true),
      Story.Host.setHttpSilent(tailnet, true),
      Story.Host.setHttpSilent(sshLoopback, true),
      Auth.startAttempt(lan, { as: "lan", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(tailnet, { as: "tailnet", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(sshLoopback, { as: "ssh", kind: "bearer", connectionMethod: "ssh" }),
      Story.advance("3100 millis"),
      Auth.expectAttempt("lan", {
        failed: { tag: "ConnectionTransientError", reason: "timeout" },
      }),
      Auth.expectAttempt("tailnet", "pending"),
      Auth.expectAttempt("ssh", "pending"),
      Story.advance("7500 millis"),
      Auth.expectAttempt("tailnet", { failed: {} }),
      Auth.expectAttempt("ssh", { failed: {} }),
    );
  });

  it.effect(
    "enforces checked-descriptor cache rules and blocks warm identity impersonation without fetching ws-ticket",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
      });

      return Story.make({ name: "checked-descriptor-cache-and-pinning", hosts: [lan] })(
        // Single-use cache hit (0 fetches), then next authorize re-reads (+1).
        Auth.rememberCounts(lan),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 0 }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 1 }),

        // 6s TTL expiry drops cache (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Story.advance("6100 millis"),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 2 }),

        // Plain LAN with keepHost=false refuses cached descriptor and re-reads (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: false }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 3 }),

        // Cached mismatch or Option.none() forces a fresh read instead of poisoning/blocking (+2).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, environmentId: "stale-cached-id" }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 4 }),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, none: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 5 }),

        // Warm identity change blocks with configuration without requesting ws-ticket.
        Auth.setIdentity(lan, "impostor-env"),
        Auth.rememberCounts(lan),
        Auth.authorize(lan, {
          mode: "bearer",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(lan, { wsTicketFetchesDelta: 0 }),
        Auth.setIdentity(lan, null),
      );
    },
  );

  it.effect(
    "renews expired direct DPoP tokens, preserves structured 401 failureCause/traceId, and retries session_expired once",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
        dpopEnabled: true,
      });

      return Story.make({ name: "direct-dpop-renewal-and-401s", hosts: [lan] })(
        Auth.seedDirectDpop(lan, { accessToken: "expired-direct-token", expiresInMs: -1_000 }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectHttpAuthTag: "Dpop",
          expectRenewedFrom: "expired-direct-token",
        }),
        Auth.rememberCounts(lan),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            dpopFailureReason: "key_mismatch",
            traceId: "trace-dpop_proof_rejected",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "dpop_proof_rejected",
            traceId: "trace-dpop_proof_rejected",
          },
        }),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-session_revoked",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "session_revoked",
            traceId: "trace-session_revoked",
          },
        }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 0 }),

        Auth.setHostFault(lan, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(lan, { mode: "direct-dpop" }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 1 }),
      );
    },
  );

  it.effect(
    "preserves live WS across HTTP DPoP refresh and coalesces 6-way renewal despite initiator interruption",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-refresh-and-coalescing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        // Live WS stays healthy (gen 1, 0 new sockets) when HTTP DPoP token expires and refreshes.
        Auth.setRelayDpop(relayBox, {
          accessToken: "expired-relay-http-token",
          expiresInMs: -1_000,
        }),
        Auth.rememberCounts(relayBox),
        Auth.fetchSessionState(relayBox, { expectAuthenticated: true }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1, socketsDelta: 0 }),
        Story.Client.expectConnected(relayBox, { generation: 1 }),

        // 6-way single-flight coalescing survives initiator interruption and guards stale rejectedAccessToken.
        Auth.setRelayDpop(relayBox, { accessToken: "expired-for-coalesce", expiresInMs: -1_000 }),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "coalesce", kind: "dpop-http", count: 6 }),
        Auth.interruptFirst("coalesce"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("coalesce", { sharedToken: { count: 5, saveAs: "coalesced" } }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1 }),

        Auth.rememberCounts(relayBox),
        Auth.authorize(relayBox, {
          mode: "dpop-http",
          rejectedAccessToken: "expired-for-coalesce",
          expectSameTokenAs: "coalesced",
        }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 0 }),
      );
    },
  );

  it.effect(
    "blocks mid-flight logout renewal without persistence and preserves manual bearer envs on sign-out",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });
      const manualBox = Story.Host.define("env-manual-keep", {
        label: "Manual Box",
        httpBaseUrl: "https://manual-box.example.test",
      });

      return Story.make({
        name: "relay-logout-midflight-and-signout-cleanup",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox, manualBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerBearer(manualBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(manualBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        Auth.setRelayDpop(relayBox, null),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "mid-logout", kind: "dpop-http" }),
        Auth.setCloudState("signed-out"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("mid-logout", {
          failed: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Auth.expectCounts(relayBox, { hostHttpRequestsDelta: 0 }),
        Auth.expectDpopCache(relayBox, { relayAbsent: true }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ absent: [relayBox], present: [manualBox] }),
        Story.Client.expectConnected(manualBox),
      );
    },
  );

  it.effect(
    "adopts discovered relay environments, respects removal tombstones, and resets tombstones on sign-out",
    () => {
      const discoveredBox = Story.Host.define("env-discovered", {
        label: "Discovered Box",
        httpBaseUrl: "https://discovered.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-discovery-adoption-and-tombstones",
        hosts: [discoveredBox],
      })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-2"),
        Story.Relay.linkHost(discoveredBox, {
          status: "online",
          checkedAt: "2026-06-06T01:00:00.000Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),

        Story.Client.remove(discoveredBox),
        Story.Relay.refreshDiscovery(),
        Story.settle(12),
        Auth.expectRegistryState({ absent: [discoveredBox], removedTombstones: [discoveredBox] }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ removedTombstonesEmpty: true }),
        Story.Relay.signIn("account-2"),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "drops the T3 Connect routes of a machine the account no longer lists, and no data",
    () => {
      const connectOnly = Story.Host.define("env-connect-only", {
        label: "Connect Only",
        httpBaseUrl: "https://connect-only.example.test",
        dpopEnabled: true,
      });
      const paired = Story.Host.define("env-also-paired", {
        label: "Also Paired",
        httpBaseUrl: "https://paired.example.test",
        dpopEnabled: true,
      });
      const both = [connectOnly, paired];
      const relist = [Story.Relay.refreshDiscovery(), Story.settle(12)];
      const routes = (expected: ReadonlyArray<ReadonlyArray<string>>) =>
        Story.do(`saved routes ${JSON.stringify(expected)}`, (state) => {
          expect(
            both.map(({ environmentId }) =>
              (state.storage.targetsByEnv.get(environmentId) ?? []).map((target) => target._tag),
            ),
          ).toEqual(expected);
        });
      const kept = [["RelayConnectionTarget"], ["BearerConnectionTarget", "RelayConnectionTarget"]];
      const cachedRow = `${connectOnly.environmentId}::usage`;

      return Story.make({ name: "relay-discovery-drops-unlisted", hosts: both })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-1"),
        ...both.map((box) => Story.Relay.linkHost(box)),
        Story.Relay.refreshDiscovery(),
        ...both.map((box) => Story.Client.awaitConnected(box, { minGeneration: 1 })),
        Story.Client.registerBearer(paired),
        Story.Client.setEnabled(connectOnly, false),
        routes(kept),

        // Neither a failed listing nor another account's removes anything.
        Story.do("the account removes both, and its list does not load", (state) => {
          for (const box of both) state.relay.unlinkHost(box.environmentId);
          state.relay.listFails = true;
          state.storage.queryCache.set(cachedRow, "cached");
        }),
        ...relist,
        routes(kept),
        Story.do("the list loads again", (state) => {
          state.relay.listFails = false;
        }),
        Story.Relay.signIn("account-1", fakeClerkToken("account-2")),
        ...relist,
        routes(kept),

        Story.Relay.signIn("account-1"),
        ...relist,
        routes([[], ["BearerConnectionTarget"]]),
        Auth.expectRegistryState({
          absent: [connectOnly],
          present: [paired],
          removedTombstonesEmpty: true,
        }),
        Story.do("cached data stays", (state) => {
          expect(state.storage.ownedDataCleared).toEqual([]);
          expect(state.storage.queryCache.has(cachedRow)).toBe(true);
        }),

        // Linked again, it comes back as a new machine, switched on after a restart too.
        Story.Relay.linkHost(connectOnly),
        ...relist,
        routes([["RelayConnectionTarget"], ["BearerConnectionTarget"]]),
        Story.do("switched on", (state) => {
          expect(state.storage.disabledEnvs.size).toBe(0);
        }),

        // Data kept for a dropped machine goes with the account, like that of a listed one.
        Story.do("the account removes it again", (state) => {
          state.relay.unlinkHost(connectOnly.environmentId);
        }),
        ...relist,
        Story.Client.restart(),
        Story.Relay.signOut(),
        Story.do("cached data is gone", (state) => {
          expect(state.storage.ownedDataCleared).toEqual([connectOnly.environmentId]);
          expect(state.storage.queryCache.has(cachedRow)).toBe(false);
        }),
        Auth.expectRegistryState({ present: [paired], removedTombstonesEmpty: true }),

        // Another tab saved it first, with a direct pairing. This one uses it as it is.
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-1"),
        Story.do("another tab saves it", (state) => {
          const { environmentId } = connectOnly;
          state.storage.targetsByEnv.set(environmentId, [
            new BearerConnectionTarget({ environmentId, label: "Paired", connectionId: "tab-2" }),
            new RelayConnectionTarget({ environmentId, label: "Paired" }),
          ]);
        }),
        Story.Relay.linkHost(connectOnly),
        ...relist,
        routes([["BearerConnectionTarget", "RelayConnectionTarget"], ["BearerConnectionTarget"]]),
        Auth.expectRegistryState({ present: [connectOnly, paired] }),
        Story.Relay.signOut(),
        routes([["BearerConnectionTarget"], ["BearerConnectionTarget"]]),
      );
    },
  );

  const lanEndpoint = {
    httpBaseUrl: "http://192.168.1.77:3773",
    wsBaseUrl: "ws://192.168.1.77:3773",
  };
  const rotatedRelay = "https://deep-relay-v2.example.test";
  const lanBox = Story.Host.define("env-dpop-lan", {
    label: "LAN DPoP Box",
    httpBaseUrl: "https://deep-relay.example.test",
    aliasOrigins: [lanEndpoint.httpBaseUrl, rotatedRelay],
    dpopEnabled: true,
  });
  const learnedLan = (name: string, connection?: { readonly directWebSocketHeaders: "dpop" }) =>
    Story.make({
      name,
      ...(connection === undefined ? {} : { connection }),
      initialCloudAccount: { accountId: "account-1" },
      hosts: [lanBox],
    });
  const connectRelay = () => [
    Story.Relay.linkHost(lanBox),
    Story.Client.registerRelay(lanBox),
    Story.Client.awaitConnected(lanBox, { minGeneration: 1 }),
  ];
  const uncachedRelay = () => [...connectRelay(), Auth.setRelayDpop(lanBox, null)];
  const expectLanMint = (...steps: Array<StoryStep>) => {
    let previousToken: string | undefined;
    let requestStart: number;
    let proofStart: number;
    let bootstrapStart: number;
    return [
      Story.do("mark the start of the LAN mint", (state) => {
        previousToken = state.storage.dpopTokens.get(lanBox.environmentId)?.accessToken;
        requestStart = state.host(lanBox).httpRequests.length;
        proofStart = state.dpopSigner.proofs.length;
        bootstrapStart = state.relay.bootstrapCredentials.length;
      }),
      ...steps,
      Story.do("verify the LAN mint and saved relay endpoint", (state) => {
        const url = `${lanEndpoint.httpBaseUrl}/oauth/token`;
        const requests = state.host(lanBox).httpRequests.slice(requestStart);
        const proofs = state.dpopSigner.proofs
          .slice(proofStart)
          .filter((p) => p.url.endsWith("/oauth/token"));
        const credentials = state.relay.bootstrapCredentials.slice(bootstrapStart);
        expect(credentials).toHaveLength(1);
        expect(proofs).toMatchObject([{ method: "POST", url }]);
        const exchange = requests.findIndex((r) => r.pathname === "/oauth/token");
        expect(requests[exchange]).toMatchObject({
          method: "POST",
          url,
          headers: { dpop: proofs[0]!.proof },
        });
        expect(new URLSearchParams(requests[exchange]!.body ?? "").get("subject_token")).toBe(
          credentials[0],
        );
        expect(requests[exchange - 1]).toMatchObject({
          method: "GET",
          url: `${lanEndpoint.httpBaseUrl}/.well-known/t3/environment`,
          cache: "no-store",
        });
        const cached = state.storage.dpopTokens.get(lanBox.environmentId);
        expect(cached?.endpoint.httpBaseUrl).toBe(lanBox.options.httpBaseUrl);
        expect(cached?.accessToken).not.toBe(previousToken);
      }),
    ];
  };

  it.effect(
    "reuses cached relay DPoP over learned LAN and refuses token leak on impersonated LAN origin",
    () => {
      const box = lanBox;
      return learnedLan("learned-lan-dpop-reuse-and-pinning")(
        ...connectRelay(),

        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        Auth.saveRelayToken(box, "before-impostor"),
        Auth.setIdentity(box, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
        Auth.rememberCounts(box, { origin: lanEndpoint.httpBaseUrl }),
        Auth.authorize(box, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: lanEndpoint.httpBaseUrl }),
        Auth.expectDpopCache(box, { relaySameAs: "before-impostor" }),
        Auth.setIdentity(box, null, { origin: lanEndpoint.httpBaseUrl }),
      );
    },
  );

  it.effect(
    "keeps LAN access after a tunnel returns HTML but never replays a refused ticket credential",
    () =>
      learnedLan("learned-lan-tunnel-response-vs-refusal")(
        ...connectRelay(),
        Auth.setRelay(lanBox, { connectFault: { kind: "offline" } }),
        Auth.saveRelayToken(lanBox, "before-proxy-error"),
        Story.Host.configure(lanBox, "tunnel returns an HTML page instead of a ticket", (host) => {
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () =>
            Effect.succeed(
              new Response("<html>Service unavailable</html>", {
                status: 200,
                headers: { "content-type": "text/html" },
              }),
            ),
          );
        }),
        Auth.rememberCounts(lanBox),
        Auth.authorize(lanBox, { mode: "dpop", expectFailure: {} }),
        Auth.expectCounts(lanBox, { wsTicketFetchesDelta: 1 }),
        Auth.expectDpopCache(lanBox, { relaySameAs: "before-proxy-error" }),
        Story.Host.configure(lanBox, "restore host ticket responses", (host) => {
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", undefined);
        }),
        Auth.rememberCounts(lanBox, { origin: lanEndpoint.httpBaseUrl }),
        Auth.authorize(lanBox, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(lanBox, {
          origin: lanEndpoint.httpBaseUrl,
          wsTicketFetchesDelta: 1,
          relayConnectsDelta: 0,
        }),

        Auth.setHostFault(lanBox, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.rememberCounts(lanBox),
        Auth.authorize(lanBox, { mode: "dpop", expectFailure: {} }),
        Auth.expectCounts(lanBox, { wsTicketFetchesDelta: 1 }),
        Auth.expectDpopCache(lanBox, { relayAbsent: true }),
        Auth.rememberCounts(lanBox, { origin: lanEndpoint.httpBaseUrl }),
        Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
        Auth.expectCounts(lanBox, { origin: lanEndpoint.httpBaseUrl, wsTicketFetchesDelta: 0 }),
      ),
  );

  it.effect("mints a learned LAN connection token at the LAN address after cloud bootstrap", () =>
    learnedLan("learned-lan-mint")(
      ...uncachedRelay(),
      Auth.rememberCounts(lanBox),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, {
        relayConnectsDelta: 1,
        descriptorFetchesDelta: 2,
        tokenExchangesDelta: 1,
      }),
      Auth.setHostFault(lanBox, {
        wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
      }),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 2, tokenExchangesDelta: 2 }),
    ),
  );

  it.effect("uses a ticket for plain LAN upgrades even when the socket supports DPoP headers", () =>
    learnedLan("learned-lan-header-mint", { directWebSocketHeaders: "dpop" })(
      ...uncachedRelay(),
      Auth.rememberCounts(lanBox),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 1, wsTicketFetchesDelta: 1 }),
    ),
  );

  it.effect("withholds the bootstrap credential when the LAN host changes during bootstrap", () =>
    learnedLan("learned-lan-changed-host")(
      Story.Relay.linkHost(lanBox),
      Auth.setRelay(lanBox, { gate: "hold" }),
      Auth.rememberCounts(lanBox),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.settle(),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 1, descriptorFetchesDelta: 1 }),
      Auth.setIdentity(lanBox, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
      Auth.setRelay(lanBox, { gate: "release" }),
      Auth.expectAttempt("lan", { failed: { reason: "configuration" } }),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 0, wsTicketFetchesDelta: 0 }),
      Story.do("no token proof for a mismatched host", (state) => {
        expect(state.dpopSigner.proofs.some((proof) => proof.url.endsWith("/oauth/token"))).toBe(
          false,
        );
      }),
    ),
  );

  it.effect("keeps the rotated relay endpoint when an older LAN mint finishes last", () =>
    learnedLan("learned-lan-relay-rotation")(
      ...uncachedRelay(),
      Story.HttpAuth.setTokenExchange(lanBox, { stall: true }),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.HttpAuth.awaitRequest(lanBox, "token"),
      Auth.setHostFault(lanBox, { tokenExchange: null }),
      Story.Relay.linkHost(lanBox, { httpBaseUrl: rotatedRelay }),
      Auth.authorize(lanBox, { mode: "dpop-http", saveTokenAs: "rotated" }),
      Auth.expectAttempt("lan", "pending"),
      Story.HttpAuth.setTokenExchange(lanBox, null),
      Auth.expectAttempt("lan", { sharedToken: { count: 1 } }),
      Auth.expectDpopCache(lanBox, { relaySameAs: "rotated" }),
      Story.HttpAuth.respond(lanBox, "session", { kind: "ok" }),
      Story.HttpAuth.fetch(lanBox, "session"),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [`${rotatedRelay}/api/auth/session`],
        relayConnects: 0,
      }),
    ),
  );

  const connectLan = () => [
    ...connectRelay(),
    Auth.setRelayDpop(lanBox, { expiresInMs: 120_000 }),
    Story.Connection.pushDiscovery(lanBox, {
      directEndpoints: [{ httpBaseUrl: lanEndpoint.httpBaseUrl, kind: "lan" }],
    }),
    Story.Client.awaitConnected(lanBox, { minGeneration: 2 }),
    Story.Connection.expectState(lanBox, {
      prepared: { httpBaseUrlContains: lanEndpoint.httpBaseUrl },
    }),
    Auth.rememberCounts(lanBox),
  ];

  it.effect("renews a rejected HTTP token at the learned LAN address", () =>
    learnedLan("learned-lan-http")(
      ...connectLan(),
      Story.HttpAuth.respond(lanBox, "session", { kind: "unauthenticated-once-then-ok" }),
      ...expectLanMint(Story.HttpAuth.fetch(lanBox, "session", { auth: "current-prepared" })),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [
          `${lanEndpoint.httpBaseUrl}/api/auth/session`,
          `${lanEndpoint.httpBaseUrl}/api/auth/session`,
        ],
        relayConnects: 1,
        freshDpopTokenOnRetry: true,
      }),
    ),
  );

  it.effect("renews a live socket at the learned LAN address before expiry", () =>
    learnedLan("learned-lan-live-renewal")(
      ...connectLan(),
      ...expectLanMint(Story.advance("60 seconds")),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 1, tokenExchangesDelta: 1, socketsDelta: 0 }),
    ),
  );

  it.effect(
    "recovers from cached relay 401 eviction and 503 rotated tunnel refresh, and blocks wrong-envId relay connect",
    () => {
      const box = Story.Host.define("env-dpop-relay-recovery", {
        label: "Relay Recovery Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["https://deep-relay-v2.example.test"],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-401-503-and-envid-guard",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // 401 session_expired evicts cached relay token and re-connects once.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // Single 503 retries the cached credential on the same origin without contacting relay.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { wsTicket: { status: 503, once: true } }),
        Auth.setRelay(box, {
          endpoint: {
            httpBaseUrl: "https://deep-relay-v2.example.test",
            wsBaseUrl: "wss://deep-relay-v2.example.test",
          },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://deep-relay.example.test",
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0, wsTicketFetchesDelta: 2 }),

        // Repeated 503 on the stale origin triggers rotated tunnel refresh via relay /connect.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 503, count: 2, origin: "https://deep-relay.example.test" },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://deep-relay-v2.example.test",
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // Wrong environmentId from relay /connect blocks with configuration without touching host.
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { environmentIdOverride: "wrong-relay-env" }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { hostHttpRequestsDelta: 0 }),
        Auth.setRelay(box, { environmentIdOverride: null }),
      );
    },
  );

  it.effect(
    "preserves live WS on failed HTTP DPoP refresh, evicts failed coalesced flights, handles session-pending, and isolates cloud accounts",
    () => {
      const box = Story.Host.define("env-dpop-faults", {
        label: "Fault DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-failure-isolation-and-accounts",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Failing HTTP DPoP refresh leaves live WS intact (gen 1, 0 new sockets).
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.fetchSessionState(box, { expectFailure: true }),
        Auth.expectCounts(box, { socketsDelta: 0 }),
        Story.Client.expectConnected(box, { generation: 1 }),

        // 6-way failed renewal shares 1 relay call and evicts the failed flight so recovery succeeds.
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "fail-batch", kind: "dpop-http", count: 6 }),
        Auth.expectAttempt("fail-batch", { failed: {} }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, { mode: "dpop-http", expectTruthyToken: true }),

        // Pending cloud session surfaces transient session-pending; account switch isolates tokens.
        Auth.setRelayDpop(box, null),
        Auth.setCloudState("pending"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: { tag: "ConnectionTransientError", reason: "session-pending" },
        }),
        Story.Relay.signIn("account-1"),
        Auth.authorize(box, { mode: "dpop-http", saveTokenAs: "acct-1" }),
        Story.Relay.signIn("account-2"),
        Auth.authorize(box, { mode: "dpop-http", expectDifferentTokenFrom: "acct-1" }),
      );
    },
  );

  it.effect(
    "runs proactive relay DPoP renewal 60s before expiry, overlaps descriptor prefetch with bootstrap, and retries after 5s on 503",
    () => {
      const rotatedRelay = "https://deep-relay-rotated.example.test";
      const box = Story.Host.define("env-dpop-proactive-relay", {
        label: "Proactive Relay Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: [rotatedRelay],
        dpopEnabled: true,
      });

      return Story.make({
        name: "proactive-relay-dpop-renewal",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.setRelayDpop(box, { expiresInMs: 120_000 }),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.startProactiveRenewal(box, { mode: "relay" }),
        Story.advance("59 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Story.advance("1 second"),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Story.advance("5 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 2 }),

        // Expiring relay DPoP renewal probes the cached endpoint concurrently with relay /connect and reuses it once.
        Auth.setRelayDpop(box, { expiresInMs: 30_000 }),
        Auth.setRelay(box, { gate: "hold" }),
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "prefetch-same-host", kind: "dpop-http" }),
        Story.settle(),
        Auth.expectCounts(box, {
          relayConnectsDelta: 1,
          descriptorFetchesDelta: 1,
          tokenExchangesDelta: 0,
        }),
        Auth.setRelay(box, { gate: "release" }),
        Auth.expectAttempt("prefetch-same-host", { sharedToken: { count: 1 } }),
        Auth.expectCounts(box, {
          relayConnectsDelta: 1,
          descriptorFetchesDelta: 1,
          tokenExchangesDelta: 1,
        }),

        // When relay rotates hostnames during renewal, the old prefetch is discarded and the new host is probed.
        Auth.setRelayDpop(box, { expiresInMs: 30_000 }),
        Auth.setRelay(box, {
          gate: "hold",
          endpoint: {
            httpBaseUrl: rotatedRelay,
            wsBaseUrl: "wss://deep-relay-rotated.example.test",
          },
        }),
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "prefetch-rotated-host", kind: "dpop-http" }),
        Story.settle(),
        Auth.expectCounts(box, {
          relayConnectsDelta: 1,
          descriptorFetchesDelta: 1,
          tokenExchangesDelta: 0,
        }),
        Auth.setRelay(box, { gate: "release" }),
        Auth.expectAttempt("prefetch-rotated-host", { sharedToken: { count: 1 } }),
        Auth.expectCounts(box, {
          relayConnectsDelta: 1,
          descriptorFetchesDelta: 2,
          tokenExchangesDelta: 1,
        }),
        Story.do("verify rotated relay descriptor and token endpoint", (state) => {
          const descriptorUrls = state
            .host(box)
            .httpRequests.filter((request) => request.pathname === "/.well-known/t3/environment")
            .map((request) => request.url);
          expect(descriptorUrls.at(-2)).toBe(
            "https://deep-relay.example.test/.well-known/t3/environment",
          );
          expect(descriptorUrls.at(-1)).toBe(`${rotatedRelay}/.well-known/t3/environment`);
          expect(state.storage.dpopTokens.get(box.environmentId)?.endpoint.httpBaseUrl).toBe(
            rotatedRelay,
          );
        }),
      );
    },
  );

  it.effect(
    "runs proactive direct DPoP renewal and keeps retrying past expiry until host recovers",
    () => {
      const box = Story.Host.define("env-dpop-proactive-direct", {
        label: "Proactive Direct Box",
        httpBaseUrl: "https://deep-direct.example.test",
        dpopEnabled: true,
      });
      const directRenewId = `direct-renew:${box.environmentId}`;

      return Story.make({ name: "proactive-direct-dpop-renewal", hosts: [box] })(
        Auth.seedDirectDpop(box, {
          connectionId: directRenewId,
          accessToken: "direct-expiring-token",
          expiresInMs: 90_000,
        }),
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { tokenExchange: { networkError: true } }),
        Auth.startProactiveRenewal(box, { mode: "direct", connectionId: directRenewId }),
        Story.advance("30 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.rememberCounts(box),
        Story.advance("70 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.setHostFault(box, { tokenExchange: null }),
        Story.advance("60 seconds"),
        Auth.expectDpopCache(box, {
          connectionId: directRenewId,
          directRenewedFrom: "direct-expiring-token",
        }),
      );
    },
  );

  it.effect(
    "retries single cached ticket/descriptor 502s without relay, guards retried descriptor failures, and renews on stale descriptor mismatch",
    () => {
      const box = Story.Host.define("env-dpop-gateway-retry", {
        label: "Gateway Retry Box",
        httpBaseUrl: "https://gateway-retry.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-single-gateway-retry-and-descriptor-guards",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://gateway-retry.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Single 502 on descriptor only retries descriptor (2 descriptor, 1 ticket, 0 relay, 0 token exchange).
        Auth.rememberCounts(box),
        Story.Host.configure(box, "fail first descriptor with 502", (host) => {
          let reads = 0;
          host.setHttpHandler("/.well-known/t3/environment", () =>
            Effect.sync(() =>
              ++reads === 1
                ? new Response("Bad Gateway", { status: 502 })
                : Response.json(host.descriptor),
            ),
          );
        }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, {
          descriptorFetchesDelta: 2,
          wsTicketFetchesDelta: 1,
          relayConnectsDelta: 0,
          tokenExchangesDelta: 0,
        }),

        // Single 502 on both ticket and descriptor retries both with cached credential (0 relay).
        Auth.rememberCounts(box),
        Story.Host.configure(box, "fail first descriptor with 502", (host) => {
          let reads = 0;
          host.setHttpHandler("/.well-known/t3/environment", () =>
            Effect.sync(() =>
              ++reads === 1
                ? new Response("Bad Gateway", { status: 502 })
                : Response.json(host.descriptor),
            ),
          );
        }),
        Auth.setHostFault(box, { wsTicket: { status: 502, once: true } }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, {
          descriptorFetchesDelta: 2,
          wsTicketFetchesDelta: 2,
          relayConnectsDelta: 0,
          tokenExchangesDelta: 0,
        }),

        // Retried public descriptor returning mismatch or 403 stops without relay call and keeps cache.
        Auth.saveRelayToken(box, "cached-before-retried-errors"),
        Auth.rememberCounts(box),
        Story.Host.configure(box, "502 then mismatch descriptor before ticket 530", (host) => {
          let reads = 0;
          const retried = Deferred.makeUnsafe<void>();
          host.setHttpHandler("/.well-known/t3/environment", () =>
            Effect.gen(function* () {
              if (++reads === 1) return new Response(null, { status: 502 });
              yield* Deferred.succeed(retried, undefined);
              return Response.json({ ...host.descriptor, environmentId: "another-host" });
            }),
          );
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () =>
            Deferred.await(retried).pipe(
              Effect.andThen(Effect.yieldNow),
              Effect.andThen(Effect.yieldNow),
              Effect.as(new Response(null, { status: 530 })),
            ),
          );
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Auth.expectDpopCache(box, { relaySameAs: "cached-before-retried-errors" }),

        Auth.rememberCounts(box),
        Story.Host.configure(box, "502 then 403 descriptor before ticket 530", (host) => {
          let reads = 0;
          const retried = Deferred.makeUnsafe<void>();
          host.setHttpHandler("/.well-known/t3/environment", () =>
            Effect.gen(function* () {
              if (++reads === 1) return new Response(null, { status: 502 });
              yield* Deferred.succeed(retried, undefined);
              return new Response(null, { status: 403 });
            }),
          );
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () =>
            Deferred.await(retried).pipe(
              Effect.andThen(Effect.yieldNow),
              Effect.andThen(Effect.yieldNow),
              Effect.as(new Response(null, { status: 530 })),
            ),
          );
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { httpStatus: 403 },
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Auth.expectDpopCache(box, { relaySameAs: "cached-before-retried-errors" }),

        // Stale relay descriptor mismatch on initial read renews via relay /connect.
        Auth.rememberCounts(box),
        Story.Host.configure(box, "mismatch first descriptor then valid", (host) => {
          let reads = 0;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", undefined);
          host.setHttpHandler("/.well-known/t3/environment", () =>
            Effect.sync(() =>
              ++reads === 1
                ? Response.json({ ...host.descriptor, environmentId: "stale-host" })
                : Response.json(host.descriptor),
            ),
          );
        }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, { relayConnectsDelta: 1, tokenExchangesDelta: 1 }),
        Story.Host.configure(box, "clear custom descriptor handler", (host) => {
          host.setHttpHandler("/.well-known/t3/environment", undefined);
        }),
      );
    },
  );

  it.effect(
    "keeps LAN working while relay is offline after public 502/530/410 failures and rediscovers new endpoint on reconnect",
    () => {
      const box = Story.Host.define("env-dpop-lan-rediscover", {
        label: "LAN Rediscovery Box",
        httpBaseUrl: "https://stale-public.example.test",
        aliasOrigins: ["http://192.168.1.78:3773", "https://new-public.example.test"],
        dpopEnabled: true,
      });
      const lanEndpoint = {
        httpBaseUrl: "http://192.168.1.78:3773",
        wsBaseUrl: "ws://192.168.1.78:3773",
      };

      return Story.make({
        name: "relay-offline-lan-continuity-and-rediscovery",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://stale-public.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Public 530 while relay is offline marks endpointNeedsDiscovery while preserving cached LAN access.
        Auth.setRelay(box, {
          connectFault: { kind: "offline" },
          endpoint: {
            httpBaseUrl: "https://new-public.example.test",
            wsBaseUrl: "wss://new-public.example.test",
          },
        }),
        Auth.setHostFault(box, {
          wsTicket: { status: 530, origin: "https://stale-public.example.test", once: true },
        }),
        Auth.authorize(box, { mode: "dpop", expectFailure: {} }),

        // LAN directEndpoint still succeeds with cached credential (0 relay calls).
        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        // When relay comes back online, HTTP auth rediscovers the new public endpoint.
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectHttpBaseUrl: "https://new-public.example.test",
        }),

        // Another tab refreshes the credential while a ticket on the same tunnel hangs.
        Auth.setRelay(box, { connectFault: { kind: "offline" } }),
        Story.Connection.setEndpoint(box, {
          origin: "https://new-public.example.test",
          httpSilent: true,
        }),
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "old-tunnel", kind: "dpop" }),
        Story.settle(),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 1 }),
        Auth.setRelayDpop(box, { accessToken: "refreshed-in-another-tab" }),
        Auth.saveRelayToken(box, "other-tab"),
        Story.advance("3 seconds"),
        Auth.expectAttempt("old-tunnel", { failed: {} }),
        Auth.expectDpopCache(box, { relaySameAs: "other-tab" }),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
      );
    },
  );

  it.effect(
    "handles stale public endpoint recovery, mismatch, relay 403/invalid-response, LAN 502 status, and unregistered HTTP auth",
    () => {
      const box = Story.Host.define("env-dpop-stale-matrix", {
        label: "Stale Matrix Box",
        httpBaseUrl: "https://stale-matrix.example.test",
        aliasOrigins: ["http://192.168.1.79:3773"],
        dpopEnabled: true,
      });
      const unregisteredBox = Story.Host.define("env-dpop-unregistered", {
        label: "Unregistered Box",
        httpBaseUrl: "https://unregistered.example.test",
        dpopEnabled: true,
      });
      const lanEndpoint = {
        httpBaseUrl: "http://192.168.1.79:3773",
        wsBaseUrl: "ws://192.168.1.79:3773",
      };

      return Story.make({
        name: "stale-endpoint-matrix-and-lan-502",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box, unregisteredBox],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://stale-matrix.example.test" }),
        Story.Relay.linkHost(unregisteredBox, {
          httpBaseUrl: "https://unregistered.example.test",
        }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Stale endpoint whose host recovered (with one 502 ticket) succeeds while relay is offline.
        Auth.saveRelayToken(box, "original-token"),
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: true }),
        Auth.setRelay(box, { connectFault: { kind: "offline" } }),
        Auth.setHostFault(box, { wsTicket: { status: 502, once: true } }),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectSameTokenAs: "original-token",
          expectHttpBaseUrl: "https://stale-matrix.example.test",
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://stale-matrix.example.test",
        }),

        // Stale endpoint whose host answers a different environmentId blocks with configuration and 0 ws-ticket calls.
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: true }),
        Auth.setIdentity(box, "other-host"),
        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0 }),
        Auth.setIdentity(box, null),

        // Stale endpoint denied by relay (403) fails with httpStatus 403 without sending auth/dpop headers to host.
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: true }),
        Auth.setRelay(box, { connectFault: { kind: "forbidden" } }),
        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: { httpStatus: 403 },
        }),
        Auth.expectHostRequestsSinceBaselineHaveNoAuth(box),

        // Stale endpoint whose relay returns endpoint_response_invalid fails with failureCause invalid_response and 0 ws-ticket calls.
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: true }),
        Auth.setRelay(box, { connectFault: { kind: "endpoint_response_invalid" } }),
        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { failureCause: "invalid_response" },
        }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0 }),
        Auth.setRelay(box, { connectFault: null }),

        // Stale endpoint whose relay returns the same hostname reuses the concurrent descriptor probe once.
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: true }),
        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://stale-matrix.example.test",
        }),
        Auth.expectCounts(box, {
          relayConnectsDelta: 1,
          descriptorFetchesDelta: 1,
          tokenExchangesDelta: 1,
        }),

        // Stale endpoint falls back to a post-bootstrap descriptor fetch when the initial probe fails transiently.
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: true }),
        Story.do("fail only the first descriptor probe with 502", (state) => {
          const host = state.host(box);
          let remaining = 1;
          host.setHttpHandler("/.well-known/t3/environment", () => {
            if (remaining > 0) {
              remaining -= 1;
              return Effect.succeed(new Response("bad gateway", { status: 502 }));
            }
            return Effect.succeed(Response.json(host.descriptor));
          });
        }),
        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://stale-matrix.example.test",
        }),
        Auth.expectCounts(box, {
          relayConnectsDelta: 1,
          descriptorFetchesDelta: 2,
          tokenExchangesDelta: 1,
        }),
        Story.do("clear custom descriptor handler", (state) => {
          state.host(box).setHttpHandler("/.well-known/t3/environment", undefined);
        }),

        // Failed LAN ticket (502) using cached Connect credential preserves via:"direct" and httpStatus:502 with 0 relay calls.
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: false }),
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 502, origin: lanEndpoint.httpBaseUrl, once: true },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectFailure: { via: "direct", httpStatus: 502 },
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        // Newly refreshed token immediately rejected (401) is removed from token cache.
        Auth.setRelayDpop(box, null),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_revoked", once: true },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Auth.expectDpopCache(box, { relayAbsent: true }),

        // Unregistered environment outside saved catalog still authorizes HTTP without persisting a token.
        Story.do("skip persisting DPoP tokens for unregistered environments", (state) => {
          state.storage.skipUnregisteredDpopPut = true;
        }),
        Auth.authorize(unregisteredBox, {
          mode: "dpop-http",
          expectTruthyToken: true,
        }),
        Story.do("confirm no token persisted for unregistered environment", (state) => {
          expect(state.storage.dpopTokens.has(unregisteredBox.environmentId)).toBe(false);
        }),
      );
    },
  );

  it.effect(
    "retries a timed-out cached relay ticket once when the parallel descriptor confirms the host is alive",
    () => {
      const box = Story.Host.define("env-cached-ticket-timeout", {
        label: "Slow Ticket Box",
        httpBaseUrl: "https://slow-ticket.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "cached-ticket-timeout-retry-on-alive-host",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://slow-ticket.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // First ticket stalls past the 3s cached timeout while /.well-known/t3/environment answers 200.
        Auth.rememberCounts(box),
        Story.Host.configure(box, "stall first ws-ticket then succeed on retry", (host) => {
          let attempts = 0;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.never;
            }
            return Effect.succeed(
              Response.json({
                ticket: "retried-ticket",
                expiresAt: "2030-01-01T00:00:00.000Z",
              }),
            );
          });
        }),
        Auth.startAttempt(box, { as: "slow-ticket", kind: "dpop" }),
        Story.advance("3100 millis"),
        Story.settle(),
        Auth.expectAttempt("slow-ticket", { sharedToken: { count: 1 } }),
        Auth.expectCounts(box, {
          descriptorFetchesDelta: 1,
          wsTicketFetchesDelta: 2,
          relayConnectsDelta: 0,
        }),

        // If the timeout-retried ticket returns 502, do not stack a 3rd same-endpoint gateway retry.
        Auth.setRelay(box, { connectFault: { kind: "offline" } }),
        Auth.rememberCounts(box),
        Story.Host.configure(box, "stall first ws-ticket then return 502 on retry", (host) => {
          let attempts = 0;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.never;
            }
            return Effect.succeed(new Response("Bad Gateway", { status: 502 }));
          });
        }),
        Auth.startAttempt(box, { as: "timeout-then-502", kind: "dpop" }),
        Story.advance("3100 millis"),
        Story.settle(),
        Auth.expectAttempt("timeout-then-502", {
          failed: { tag: "ConnectionTransientError" },
        }),
        Auth.expectCounts(box, {
          wsTicketFetchesDelta: 2,
          relayConnectsDelta: 1,
        }),

        // A 502 at 2.5s followed by a hanging gateway retry stays bounded by the 10s total budget (not 12.5s).
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: false }),
        Auth.rememberCounts(box),
        Story.Host.configure(box, "delay 502 by 2.5s then hang gateway retry", (host) => {
          let attempts = 0;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.sleep("2500 millis").pipe(
                Effect.as(new Response("Bad Gateway", { status: 502 })),
              );
            }
            return Effect.never;
          });
        }),
        Auth.startAttempt(box, { as: "gateway-retry-budget", kind: "dpop" }),
        Story.settle(),
        Story.advance("2600 millis"),
        Story.settle(),
        Auth.expectAttempt("gateway-retry-budget", "pending"),
        Auth.expectCounts(box, {
          wsTicketFetchesDelta: 2,
          relayConnectsDelta: 0,
        }),
        Story.advance("7500 millis"),
        Story.settle(),
        Auth.expectAttempt("gateway-retry-budget", {
          failed: { tag: "ConnectionTransientError" },
        }),
        Auth.expectCounts(box, {
          wsTicketFetchesDelta: 2,
          relayConnectsDelta: 1,
        }),

        // Legacy bare /websocket-ticket timeout (after /rpc 404) does not re-trigger /rpc retry.
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: false }),
        Auth.rememberCounts(box),
        Story.Host.configure(box, "return 404 on /rpc and stall bare /websocket-ticket", (host) => {
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () =>
            Effect.succeed(new Response("Not Found", { status: 404 })),
          );
          host.setHttpHandler("/api/auth/websocket-ticket", () => Effect.never);
        }),
        Auth.startAttempt(box, { as: "legacy-bare-timeout", kind: "dpop" }),
        Story.settle(),
        Story.advance("3100 millis"),
        Story.settle(),
        Auth.expectAttempt("legacy-bare-timeout", {
          failed: { tag: "ConnectionTransientError" },
        }),
        Auth.expectCounts(box, {
          wsTicketFetchesDelta: 1,
          relayConnectsDelta: 1,
        }),
        Story.Host.configure(box, "clear custom bare ticket handler", (host) => {
          host.setHttpHandler("/api/auth/websocket-ticket", undefined);
        }),
        Auth.setRelay(box, { connectFault: null }),

        // Signing out while the first cached ticket stalls stops the timeout retry without a 2nd ticket.
        Auth.setRelayDpop(box, { endpointNeedsDiscovery: false }),
        Auth.rememberCounts(box),
        Story.Host.configure(box, "stall ws-ticket indefinitely", (host) => {
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () => Effect.never);
        }),
        Auth.startAttempt(box, { as: "timeout-after-signout", kind: "dpop" }),
        Story.settle(),
        Auth.setCloudState("signed-out"),
        Story.advance("3100 millis"),
        Story.settle(),
        Auth.expectAttempt("timeout-after-signout", {
          failed: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Auth.expectCounts(box, {
          wsTicketFetchesDelta: 1,
          relayConnectsDelta: 0,
        }),
        Story.Host.configure(box, "clear custom ticket handler", (host) => {
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", undefined);
        }),
      );
    },
  );
});
