import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import { it } from "vite-plus/test";
import { now as seconds, sign } from "./environmentProofs.ts";

import {
  authenticateEnvironment,
  handleEnvironments,
  verifyActivityProof,
} from "./environments.ts";
import { createTestDb, mockFetch } from "./testSupport.ts";
import type { Env } from "./types.ts";

const relay = "https://relay.example";
const environmentId = "host";
const base = "/v1/environments/host";
const links = "/v1/client/environment-links";
const exchangePath = "/v1/client/dpop-token";
const descriptor = {
  environmentId,
  label: "My host",
  platform: { os: "linux", arch: "arm64" },
  serverVersion: "1.0",
  capabilities: { repositoryIdentity: false },
};
const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
const flags = {
  managedTunnelsEnabled: false,
  notificationsEnabled: true,
  liveActivitiesEnabled: false,
};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("base64url");

function host() {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const environmentPublicKey = publicKey.export({ type: "spki", format: "pem" }).toString().trim();
  function proof(typ: string, claims: object) {
    const iat = seconds();
    const payload = {
      iss: "t3-env:host",
      aud: relay,
      sub: environmentId,
      environmentId,
      jti: crypto.randomUUID(),
      iat,
      exp: iat + 300,
      ...claims,
    };
    const data = encode({ alg: "EdDSA", typ }) + "." + encode(payload);
    return data + "." + NodeCrypto.sign(null, Buffer.from(data), privateKey).toString("base64url");
  }
  function link(challenge: string, extra = {}) {
    return proof("t3-env-link+jwt", {
      descriptor,
      environmentPublicKey,
      origin,
      challenge,
      endpoint: {
        providerKind: "manual",
        httpBaseUrl: "http://localhost:3773",
        wsBaseUrl: "ws://localhost:3773",
      },
      scopes: ["agent_activity_notifications", "managed_tunnels"],
      ...extra,
    });
  }
  return { link, proof };
}

function client() {
  const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { crv, kty, x, y } = pair.publicKey.export({ format: "jwk" });
  const jwk = { crv, kty, x, y };
  const jkt = hash(JSON.stringify(jwk));
  function headers(path: string, accessToken?: string, claims = {}) {
    const data =
      encode({ typ: "dpop+jwt", alg: "ES256", jwk }) +
      "." +
      encode({
        htm: "POST",
        htu: relay + path,
        iat: seconds(),
        jti: crypto.randomUUID(),
        ...(accessToken && { ath: hash(accessToken) }),
        ...claims,
      });
    const signature = NodeCrypto.sign("sha256", Buffer.from(data), {
      key: pair.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    return {
      dpop: data + "." + signature.toString("base64url"),
      ...(accessToken && { authorization: "DPoP " + accessToken }),
    };
  }
  return { jkt, headers };
}

function setup() {
  const env: Env = {
    DB: createTestDb("environments.sql", "tunnels.sql", "sessions.sql"),
    RELAY_URL: relay,
    RELAY_PRIVATE_KEY: JSON.stringify(
      NodeCrypto.generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }),
    ),
    RELAY_MASTER_KEY: "master",
    CF_ACCOUNT_ID: "account",
    CF_ZONE_ID: "zone",
    CF_API_TOKEN: "cf",
    TUNNEL_DOMAIN: "example.com",
  };
  const session = sign(env, "personal-relay-session+jwt", { sid: "client" }, 300);
  const machine = host();
  const device = client();
  async function send(
    path: string,
    payload?: unknown,
    headers: HeadersInit = {},
    status = 200,
    method = "POST",
  ) {
    const request = new Request(relay + path, {
      method,
      headers,
      body: payload instanceof URLSearchParams ? payload : JSON.stringify(payload),
    });
    const response = await handleEnvironments(
      request,
      env,
      async (subject) => {
        if (path === exchangePath) NodeAssert.equal(subject, (await session).token);
        return "personal";
      },
      { waitUntil: () => {} },
    ).catch((error: unknown) => {
      if (error instanceof Response) return error;
      throw error;
    });
    NodeAssert.ok(response);
    NodeAssert.equal(response.status, status);
    return await response.json();
  }
  async function challenge(permissions = flags) {
    return (await send("/v1/client/environment-link-challenges", permissions)).challenge;
  }
  async function link() {
    return send(links, { ...flags, proof: machine.link(await challenge()) });
  }
  async function exchange(
    scope = "environment:status environment:connect",
    headers = device.headers(exchangePath),
    status = 200,
  ) {
    await env.DB.prepare("INSERT OR IGNORE INTO personal_sessions VALUES ('client', 'hash', ?)")
      .bind(seconds() + 1800)
      .run();
    return send(
      exchangePath,
      new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        client_id: "t3-web",
        resource: relay,
        subject_token: (await session).token,
        scope,
      }),
      headers,
      status,
    );
  }
  return { env, machine, device, send, link, challenge, exchange };
}

it("links are single use, pinned to a key, renewable only while active and removed by linkedAt", async () => {
  const { env, machine, send, challenge, link } = setup();
  const token = await challenge();
  const input = { ...flags, proof: machine.link(token) };
  NodeAssert.equal(
    (await send(links, { ...input, managedTunnelsEnabled: true }, {}, 400)).reason,
    "challenge_invalid",
  );
  const { environmentCredential } = await send(links, input);
  const auth = () =>
    authenticateEnvironment(
      new Request(relay, { headers: { authorization: "Bearer " + environmentCredential } }),
      env,
      environmentId,
    );
  NodeAssert.equal(await auth(), "personal");
  NodeAssert.equal((await send(links, input, {}, 400)).reason, "replayed_nonce");
  NodeAssert.equal(
    (await send(links, { ...flags, proof: machine.link(token) }, {}, 400)).reason,
    "challenge_invalid",
  );
  NodeAssert.equal(
    (await send(links, { ...flags, proof: host().link(await challenge()) }, {}, 400)).reason,
    "environment_key_mismatch",
  );
  const list = async () => (await send("/v1/environments", undefined, {}, 200, "GET")).environments;
  const [record] = await list();
  NodeAssert.equal(record.label, descriptor.label);
  NodeAssert.equal(record.environmentCredential, undefined);
  await send(links, { ...flags, renewOnly: true, proof: machine.link(await challenge()) });
  await NodeAssert.rejects(auth(), { status: 401 });
  NodeAssert.deepEqual(await list(), [record]);
  const remove = () =>
    send(
      links + "/host?linkedAt=" + encodeURIComponent(record.linkedAt),
      undefined,
      {},
      200,
      "DELETE",
    );
  NodeAssert.deepEqual(await remove(), { ok: true });
  NodeAssert.deepEqual(await list(), []);
  NodeAssert.equal(
    (
      await send(
        links,
        { ...flags, renewOnly: true, proof: machine.link(await challenge()) },
        {},
        400,
      )
    ).reason,
    "link_removed",
  );
  await link();
  NodeAssert.deepEqual(await remove(), { ok: false });
  NodeAssert.equal((await list()).length, 1);
});

it("validates activity against the environment signature and consumes its nonce once", async () => {
  const { env, link, machine } = setup();
  await link();
  const activity = { threadId: "t1", state: null };
  const proof = machine.proof("t3-env-activity+jwt", activity);
  await NodeAssert.rejects(
    verifyActivityProof(env, environmentId, proof, { ...activity, threadId: "t2" }),
    { status: 401 },
  );
  await NodeAssert.rejects(verifyActivityProof(env, environmentId, proof), { status: 401 });
  await verifyActivityProof(env, environmentId, proof, activity);
  await NodeAssert.rejects(verifyActivityProof(env, environmentId, proof, activity), {
    status: 401,
  });
});

it("DPoP binds exchange, key, scope, URL and token hash to one use", async () => {
  const { env, device, exchange, send } = setup();
  const exchangeHeaders = device.headers(exchangePath);
  await exchange("mobile:registration", undefined, 401);
  const { access_token } = await exchange("environment:status", exchangeHeaders);
  NodeAssert.equal(
    (await exchange("environment:status", exchangeHeaders, 401)).dpopFailureReason,
    "replay",
  );
  const path = base + "/status";
  const failed = async (headers: HeadersInit) =>
    (await send(path, undefined, headers, 401)).dpopFailureReason;
  NodeAssert.equal(await failed(client().headers(path, access_token)), "key_mismatch");
  NodeAssert.equal(
    await failed(device.headers(path, access_token, { ath: "wrong" })),
    "token_mismatch",
  );
  NodeAssert.equal(
    await failed(device.headers(base + "/connect", access_token)),
    "request_mismatch",
  );
  await send(
    base + "/connect",
    { clientProofKeyThumbprint: device.jkt },
    device.headers(base + "/connect", access_token),
    401,
  );
  const headers = device.headers(path, access_token);
  NodeAssert.equal(
    (await send(path, undefined, headers, 403)).reason,
    "environment_link_not_found",
  );
  NodeAssert.equal(await failed(headers), "replay");
  await env.DB.exec("DELETE FROM personal_sessions");
  const signedOut = await send(path, undefined, device.headers(path, access_token), 401);
  NodeAssert.equal(signedOut.reason, "invalid_bearer");
});

it("cleans up a failed first link but keeps a live tunnel when renewal fails", async () => {
  const { env, machine, send, challenge } = setup();
  const managed = { ...flags, managedTunnelsEnabled: true };
  const link = async (status: number) =>
    send(links, { ...managed, proof: machine.link(await challenge(managed)) }, {}, status);
  let tunnel: { id: string; name: string } | null = null;
  let failToken = true;
  const ok = (result: unknown) => Response.json({ success: true, result });
  mockFetch(async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/cfd_tunnel")) {
      if (init.method === "GET") return ok(tunnel ? [tunnel] : []);
      tunnel = { id: "first", name: JSON.parse(String(init.body)).name };
    }
    if (path.endsWith("/dns_records")) return ok([]);
    if (path.endsWith("/token"))
      return failToken ? new Response(null, { status: 503 }) : ok("connector");
    if (init.method === "DELETE") tunnel = null;
    return ok(tunnel);
  });
  await link(503);
  NodeAssert.equal(tunnel, null);
  NodeAssert.equal(await env.DB.prepare("SELECT * FROM tunnel_allocations").first(), null);
  failToken = false;
  await link(200);
  failToken = true;
  await link(503);
  NodeAssert.ok(tunnel);
  NodeAssert.equal(
    await env.DB.prepare("SELECT tunnel_id FROM tunnel_allocations").first("tunnel_id"),
    "first",
  );
});

it("managed link, signed health and mint, release and recovery use the allocated hostname", async () => {
  const { machine, send, device, exchange, challenge } = setup();
  const managed = { ...flags, managedTunnelsEnabled: true };
  const challengeToken = await challenge(managed);
  const proof = machine.link(challengeToken, {
    endpoint: {
      providerKind: "cloudflare_tunnel",
      httpBaseUrl: "https://untrusted.example",
      wsBaseUrl: "wss://untrusted.example",
    },
  });
  let active: { name: string; id: string } | null = null;
  let created = 0;
  let publicKey: string;
  let hostname: string;
  let corrupt = false;
  const ok = (result: unknown) => Response.json({ success: true, result });
  mockFetch(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const data = JSON.parse(String(init.body ?? "{}"));
    if (url.hostname === "api.cloudflare.com") {
      if (url.pathname.endsWith("/cfd_tunnel")) {
        if (init.method === "GET") return ok([]);
        active = { name: data.name, id: "tunnel-" + ++created };
        return ok(active);
      }
      if (url.pathname.endsWith("/configurations")) {
        NodeAssert.equal(data.config.ingress[0].service, "http://127.0.0.1:3773");
        return ok(data);
      }
      if (url.pathname.endsWith("/dns_records")) return ok([]);
      if (url.pathname.endsWith("/token")) return ok("connector-" + created);
      if (init.method === "DELETE") active = null;
      return ok(active);
    }
    NodeAssert.equal(url.hostname, hostname);
    NodeAssert.equal(init.redirect, "manual");
    const [header, payload, signature] = data.proof.split(".");
    NodeAssert.ok(
      NodeCrypto.verify(
        null,
        Buffer.from(header + "." + payload),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
    );
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    NodeAssert.equal(claims.sub, "personal");
    NodeAssert.equal(claims.aud, "t3-env:host");
    NodeAssert.equal(claims.iss, relay);
    const requestNonce = claims.nonce;
    if (url.pathname === "/api/t3-connect/health") {
      NodeAssert.deepEqual(claims.scope, ["environment:status"]);
      const reply = {
        environmentId,
        status: "online",
        descriptor,
        checkedAt: new Date(seconds() * 1000).toISOString(),
      };
      return Response.json({
        ...reply,
        proof: machine.proof("t3-env-health+jwt", { ...reply, requestNonce }),
      });
    }
    NodeAssert.equal(url.pathname, "/api/t3-connect/mint-credential");
    NodeAssert.deepEqual(claims.scope, ["environment:connect"]);
    NodeAssert.equal(claims.cnf.jkt, device.jkt);
    NodeAssert.equal(claims.clientProofKeyThumbprint, device.jkt);
    const exp = seconds() + 600;
    return Response.json({
      credential: "bootstrap",
      expiresAt: new Date(exp * 1000).toISOString(),
      proof: machine.proof("t3-env-mint+jwt", {
        exp,
        credential: "bootstrap",
        clientProofKeyThumbprint: device.jkt,
        requestNonce: corrupt ? "stale" : requestNonce,
      }),
    });
  });
  const result = await send(links, { ...managed, proof });
  publicKey = result.cloudMintPublicKey;
  hostname = new URL(result.endpoint.httpBaseUrl).hostname;
  NodeAssert.ok(hostname.endsWith(".example.com"));
  const { access_token } = await exchange();
  const invoke = (path: string, status = 200) =>
    send(
      base + path,
      { clientProofKeyThumbprint: device.jkt },
      device.headers(base + path, access_token),
      status,
    );
  NodeAssert.deepEqual((await invoke("/status")).descriptor, descriptor);
  NodeAssert.equal((await invoke("/connect")).credential, "bootstrap");
  corrupt = true;
  NodeAssert.equal((await invoke("/connect", 502)).reason, "endpoint_response_invalid");

  const headers = { authorization: "Bearer " + result.environmentCredential };
  function recovery(register: boolean) {
    const fields = {
      origin,
      cloudUserId: "personal",
      ...(register && { tunnelId: result.endpointRuntime.tunnelId }),
    };
    return {
      ...fields,
      proof: machine.proof("t3-env-managed-tunnel-recovery+jwt", {
        ...fields,
        action: register ? "register" : "recover",
        exp: seconds() + 60,
      }),
    };
  }
  const register = () => send(base + "/tunnel/recovery", recovery(true), headers);
  NodeAssert.equal((await register()).status, "ready");
  await send(links + "/host/tunnel", undefined, {}, 200, "DELETE");
  NodeAssert.equal((await invoke("/status")).offlineReason, "tunnel_released");
  NodeAssert.equal((await register()).status, "recovery_required");
  NodeAssert.equal(created, 1);
  const request = recovery(false);
  await send(
    base + "/tunnel",
    { ...request, origin: { ...origin, localHttpPort: 8080 } },
    headers,
    401,
  );
  const recovered = await send(base + "/tunnel", request, headers);
  NodeAssert.deepEqual(recovered.endpoint, result.endpoint);
  NodeAssert.equal(recovered.endpointRuntime.connectorToken, "connector-2");
  await send(base + "/tunnel", request, headers, 401);
});
