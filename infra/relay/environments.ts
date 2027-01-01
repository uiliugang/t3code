import type { Env, ExecutionContext } from "./types.ts";
import { deleteTunnel, ensureTunnel } from "./tunnels.ts";
import { connect, descriptor, equalJson, getLink, type Link } from "./environmentConnect.ts";
import {
  type Authenticate,
  body,
  consume,
  digest,
  exchange,
  failure,
  issuer,
  json,
  metadata,
  nonempty,
  object,
  publicPem,
  sign,
  unauthorized,
  verify,
} from "./environmentProofs.ts";

export { authenticateDpop } from "./environmentProofs.ts";

const challengeType = "t3-link-challenge+jwt";
const challengeKind = "environment_link_challenge";

function invalidLink(reason = "invalid_signature_or_scope"): never {
  return failure(400, "environment_link_proof_invalid", reason);
}

function flags(input: Record<string, unknown>) {
  const { notificationsEnabled, liveActivitiesEnabled, managedTunnelsEnabled } = input;
  if (
    typeof notificationsEnabled !== "boolean" ||
    typeof liveActivitiesEnabled !== "boolean" ||
    typeof managedTunnelsEnabled !== "boolean"
  )
    invalidLink();
  return { notificationsEnabled, liveActivitiesEnabled, managedTunnelsEnabled };
}

function loopback(origin: unknown) {
  if (!object(origin)) return null;
  const { localHttpHost, localHttpPort } = origin;
  if (
    !nonempty(localHttpHost) ||
    !["127.0.0.1", "localhost", "::1", "[::1]"].includes(localHttpHost) ||
    typeof localHttpPort !== "number" ||
    !Number.isInteger(localHttpPort) ||
    localHttpPort < 1 ||
    localHttpPort > 65535
  )
    return null;
  return `http://${localHttpHost === "::1" ? "[::1]" : localHttpHost}:${localHttpPort}`;
}

function validId(id: unknown): id is string {
  return nonempty(id) && id.length <= 512 && !/[/\\\p{Cc}]/u.test(id) && id !== "." && id !== "..";
}

function pathId(segment: string) {
  try {
    const id = decodeURIComponent(segment);
    if (validId(id)) return id;
  } catch {
    // Invalid path encoding.
  }
  throw new Response(null, { status: 400 });
}

async function provision(env: Env, id: string, origin: string) {
  const { hostname, tunnelId, tunnelToken } = await ensureTunnel(env, id, origin);
  const providerKind = "cloudflare_tunnel";
  return {
    endpoint: { providerKind, httpBaseUrl: "https://" + hostname, wsBaseUrl: "wss://" + hostname },
    endpointRuntime: { providerKind, connectorToken: tunnelToken, tunnelId },
  };
}

// Serialize authorization changes with provisioning. D1 transactions cannot span Cloudflare calls.
async function mutate(env: Env, id: string, operation: () => Promise<Response>) {
  const owner = crypto.randomUUID();
  const lock = await env.DB.prepare(
    `INSERT INTO environment_locks VALUES (?, ?, unixepoch() + 180)
     ON CONFLICT(environment_id) DO UPDATE SET owner=excluded.owner, expires=excluded.expires
     WHERE expires <= unixepoch() RETURNING owner`,
  )
    .bind(id, owner)
    .first();
  if (!lock) failure(500, "internal_error", "upstream_unavailable");
  try {
    return await operation();
  } finally {
    await env.DB.prepare("DELETE FROM environment_locks WHERE environment_id = ? AND owner = ?")
      .bind(id, owner)
      .run();
  }
}

async function linkEnvironment(env: Env, input: Record<string, unknown>) {
  const permissions = flags(input);
  const managed = permissions.managedTunnelsEnabled;
  if (
    ("renewOnly" in input && typeof input.renewOnly !== "boolean") ||
    ("deviceId" in input && !nonempty(input.deviceId))
  )
    invalidLink();
  const proof = await verify(env, input.proof, "t3-env-link+jwt", "link");
  if (!proof) invalidLink();
  const { environmentId: id, environmentPublicKey, endpoint, scopes } = proof;
  if (
    !validId(id) ||
    !nonempty(environmentPublicKey) ||
    !object(endpoint) ||
    (endpoint.providerKind !== "cloudflare_tunnel" && endpoint.providerKind !== "manual") ||
    !nonempty(endpoint.httpBaseUrl) ||
    !nonempty(endpoint.wsBaseUrl) ||
    !Array.isArray(scopes) ||
    scopes.some((s) => s !== "managed_tunnels" && s !== "agent_activity_notifications") ||
    (managed && !scopes.includes("managed_tunnels")) ||
    ((permissions.notificationsEnabled || permissions.liveActivitiesEnabled) &&
      !scopes.includes("agent_activity_notifications"))
  )
    invalidLink();
  if (!managed) {
    const http = URL.parse(endpoint.httpBaseUrl);
    const ws = URL.parse(endpoint.wsBaseUrl);
    if (
      !http ||
      !ws ||
      !["http:", "https:"].includes(http.protocol) ||
      !["ws:", "wss:"].includes(ws.protocol) ||
      http.username ||
      http.password ||
      ws.username ||
      ws.password
    ) {
      invalidLink("endpoint_not_secure");
    }
  }
  if (!descriptor(proof.descriptor, id)) invalidLink("descriptor_mismatch");
  const { label } = proof.descriptor;
  const origin = loopback(proof.origin);
  if (!origin) invalidLink("origin_not_allowed");
  const challenge = await verify(env, proof.challenge, challengeType, "relay");
  if (
    !challenge ||
    challenge.kind !== challengeKind ||
    Object.entries(permissions).some(([field, enabled]) => enabled && challenge[field] !== true)
  )
    invalidLink("challenge_invalid");
  const key = environmentPublicKey.replaceAll("\r\n", "\n");
  if (!(await consume(env, "link:" + key, proof))) invalidLink("replayed_nonce");
  if (!(await consume(env, "challenge", challenge))) invalidLink("challenge_invalid");
  const manual = {
    providerKind: "manual",
    httpBaseUrl: endpoint.httpBaseUrl,
    wsBaseUrl: endpoint.wsBaseUrl,
  };
  return mutate(env, id, async () => {
    const old = await getLink(env, id);
    if (input.renewOnly && !old?.credential_hash) invalidLink("link_removed");
    if (old?.credential_hash && old.public_key !== key) invalidLink("environment_key_mismatch");
    const linkedAt = old?.credential_hash
      ? old.linked_at
      : new Date(Math.max(Date.now(), old ? Date.parse(old.linked_at) + 1 : 0)).toISOString();
    const environmentCredential = crypto.randomUUID() + crypto.randomUUID();
    const credentialHash = await digest(environmentCredential);
    const cloudMintPublicKey = await publicPem(env);
    let managedEndpoint;
    try {
      // Finish any interrupted teardown before a new key can receive a connector token.
      if (old?.tunnel_origin && (!old.credential_hash || !managed)) await deleteTunnel(env, id);
      managedEndpoint = managed ? await provision(env, id, origin) : null;
    } catch {
      // A new allocation has no visible link to unlink on failure. Keep existing managed
      // bindings (including a released hostname) intact if a renewal fails.
      if (managed && !(old?.credential_hash && old.tunnel_origin)) {
        await deleteTunnel(env, id).catch(() => undefined);
      }
      failure(503, "environment_link_unavailable", "managed_endpoint_provisioning_failed");
    }
    const result = managedEndpoint ?? { endpoint: manual, endpointRuntime: null };
    await env.DB.prepare(
      `INSERT INTO environment_links
       (environment_id, linked_at, label, public_key, credential_hash, endpoint, tunnel_id, tunnel_origin, notifications_enabled, live_activities_enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(environment_id) DO UPDATE SET
         linked_at=excluded.linked_at, label=excluded.label, public_key=excluded.public_key,
         credential_hash=excluded.credential_hash, endpoint=excluded.endpoint, tunnel_id=excluded.tunnel_id, tunnel_origin=excluded.tunnel_origin,
         notifications_enabled=excluded.notifications_enabled, live_activities_enabled=excluded.live_activities_enabled`,
    )
      .bind(
        id,
        linkedAt,
        label,
        key,
        credentialHash,
        JSON.stringify(result.endpoint),
        result.endpointRuntime?.tunnelId ?? null,
        managed ? origin : null,
        Number(permissions.notificationsEnabled),
        Number(permissions.liveActivitiesEnabled),
      )
      .run();
    return json({
      ok: true,
      cloudUserId: "personal",
      environmentId: id,
      ...result,
      relayIssuer: issuer(env),
      environmentCredential,
      cloudMintPublicKey,
    });
  });
}

async function unlink(env: Env, id: string, release: boolean, linkedAt: string | null) {
  return mutate(env, id, async () => {
    const link = await getLink(env, id);
    if (!link || (linkedAt !== null && linkedAt !== link.linked_at)) return json({ ok: false });
    if (release) {
      if (!link.credential_hash || !link.tunnel_id) return json({ ok: false });
      await deleteTunnel(env, id, true);
      await env.DB.prepare("UPDATE environment_links SET tunnel_id=NULL WHERE environment_id=?")
        .bind(id)
        .run();
    } else {
      await env.DB.prepare(
        `UPDATE environment_links SET credential_hash=NULL, tunnel_id=NULL, notifications_enabled=0,
           live_activities_enabled=0 WHERE environment_id=?`,
      )
        .bind(id)
        .run();
      if (link.tunnel_origin) await deleteTunnel(env, id);
    }
    return json({ ok: true });
  });
}

async function authorizedLink(request: Request, env: Env, id: string) {
  const token = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) unauthorized("missing_bearer");
  const hash = await digest(token);
  const link = await env.DB.prepare(
    "SELECT * FROM environment_links WHERE environment_id=? AND credential_hash=?",
  )
    .bind(id, hash)
    .first<Link>();
  if (!link) unauthorized("invalid_bearer");
  return link;
}

export async function authenticateEnvironment(
  request: Request,
  env: Env,
  environmentId: string,
): Promise<string> {
  await authorizedLink(request, env, environmentId);
  return "personal";
}

export async function verifyActivityProof(
  env: Env,
  id: string,
  token: string,
  activity?: { threadId: string; state: unknown },
) {
  const link = await getLink(env, id);
  if (!link?.credential_hash) unauthorized();
  const typ = activity ? "t3-env-activity+jwt" : "t3-env-activity-wake+jwt";
  const proof = await verify(env, token, typ, { id, key: link.public_key });
  if (
    !proof ||
    (activity &&
      (proof.threadId !== activity.threadId ||
        !equalJson(proof.state, activity.state) ||
        (activity.state !== null &&
          (!object(activity.state) ||
            activity.state.environmentId !== id ||
            activity.state.threadId !== activity.threadId))))
  ) {
    failure(401, "agent_activity_publish_proof_invalid", "invalid_signature_or_payload");
  }
  if (!(await consume(env, "activity:" + link.public_key, proof))) {
    failure(401, "agent_activity_publish_proof_invalid", "replayed_nonce");
  }
}

async function recover(request: Request, env: Env, id: string, register: boolean) {
  const link = await authorizedLink(request, env, id);
  const input = await body(request);
  const origin = loopback(input.origin);
  const proof = await verify(
    env,
    input.proof,
    "t3-env-managed-tunnel-recovery+jwt",
    { id, key: link.public_key },
    60,
  );
  if (
    JSON.parse(link.endpoint).providerKind !== "cloudflare_tunnel" ||
    !proof ||
    proof.action !== (register ? "register" : "recover") ||
    proof.cloudUserId !== "personal" ||
    input.cloudUserId !== proof.cloudUserId ||
    !origin ||
    !equalJson(input.origin, proof.origin) ||
    (register && (!nonempty(input.tunnelId) || proof.tunnelId !== input.tunnelId)) ||
    !(await consume(env, "recovery:" + link.public_key, proof))
  )
    unauthorized();
  if (register) {
    const ready = input.tunnelId === link.tunnel_id && origin === link.tunnel_origin;
    return json({ status: ready ? "ready" : "recovery_required" });
  }
  return mutate(env, id, async () => {
    if ((await getLink(env, id))?.credential_hash !== link.credential_hash) unauthorized();
    const result = await provision(env, id, origin);
    await env.DB.prepare(
      "UPDATE environment_links SET endpoint=?, tunnel_id=?, tunnel_origin=? WHERE environment_id=?",
    )
      .bind(JSON.stringify(result.endpoint), result.endpointRuntime.tunnelId, origin, id)
      .run();
    return json(result);
  });
}

async function preferences(request: Request, env: Env, id: string, path: string) {
  const link = await authorizedLink(request, env, id);
  if (path === "hooks/wake") return json({ pending: false });
  const input = await body(request);
  if (path === "link-preferences") {
    if (input.holdWebhooksWhileOffline !== false) return new Response(null, { status: 400 });
    return json({ holdWebhooksWhileOffline: false });
  }
  if (typeof input.liveActivitiesEnabled !== "boolean" || input.cloudUserId !== "personal")
    unauthorized();
  const result = await env.DB.prepare(
    "UPDATE environment_links SET live_activities_enabled=? WHERE environment_id=? AND credential_hash=?",
  )
    .bind(Number(input.liveActivitiesEnabled), id, link.credential_hash)
    .run();
  if (!result.meta.changes) unauthorized();
  return json({ ok: true });
}

export async function handleEnvironments(
  request: Request,
  env: Env,
  authenticate: Authenticate,
  _ctx: ExecutionContext,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "GET") {
    if (path !== "/v1/environments") return metadata(env, path);
    await authenticate();
    const { results } = await env.DB.prepare(
      "SELECT * FROM environment_links WHERE credential_hash IS NOT NULL ORDER BY linked_at, environment_id",
    ).all<Link>();
    return json({
      environments: results.map((row) => ({
        environmentId: row.environment_id,
        label: row.label,
        linkedAt: row.linked_at,
        endpoint: JSON.parse(row.endpoint),
        activityPreferences: {
          notificationsEnabled: Boolean(row.notifications_enabled),
          liveActivitiesEnabled: Boolean(row.live_activities_enabled),
        },
      })),
    });
  }
  if (request.method === "DELETE") {
    const match = /^\/v1\/client\/environment-links\/([^/]+)(\/tunnel)?$/u.exec(path);
    if (!match?.[1]) return null;
    await authenticate();
    return unlink(env, pathId(match[1]), Boolean(match[2]), url.searchParams.get("linkedAt"));
  }
  if (request.method !== "POST") return null;
  if (path === "/v1/client/dpop-token") return exchange(request, env, authenticate);
  if (path === "/v1/client/environment-link-challenges") {
    await authenticate();
    const { token, expiresAt } = await sign(
      env,
      challengeType,
      { ...flags(await body(request)), kind: challengeKind },
      300,
    );
    return json({ challenge: token, expiresAt });
  }
  if (path === "/v1/client/environment-links") {
    await authenticate();
    return linkEnvironment(env, await body(request));
  }
  const route =
    /^\/v1\/environments\/([^/]+)\/(connect|status|tunnel|tunnel\/recovery|live-activity-preference|link-preferences|hooks\/wake)$/u.exec(
      path,
    );
  if (!route?.[1] || !route[2]) return null;
  const id = pathId(route[1]);
  const action = route[2];
  if (action === "connect" || action === "status")
    return connect(request, env, id, action === "status");
  if (action === "tunnel" || action === "tunnel/recovery")
    return recover(request, env, id, action === "tunnel/recovery");
  return preferences(request, env, id, action);
}
