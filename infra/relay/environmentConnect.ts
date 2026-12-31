import type { Env } from "./types.ts";
import {
  authenticateDpop,
  body,
  failure,
  json,
  nonempty,
  object,
  sign,
  verify,
} from "./environmentProofs.ts";

export interface Link {
  environment_id: string;
  linked_at: string;
  label: string;
  public_key: string;
  credential_hash: string | null;
  endpoint: string;
  tunnel_id: string | null;
  tunnel_origin: string | null;
  notifications_enabled: number;
  live_activities_enabled: number;
}

export function getLink(env: Env, id: string) {
  return env.DB.prepare("SELECT * FROM environment_links WHERE environment_id = ?")
    .bind(id)
    .first<Link>();
}

export function descriptor(value: unknown, id: string): value is { label: string } {
  return (
    object(value) &&
    value.environmentId === id &&
    nonempty(value.label) &&
    nonempty(value.serverVersion) &&
    object(value.platform) &&
    nonempty(value.platform.os) &&
    ["darwin", "linux", "windows", "unknown"].includes(value.platform.os) &&
    nonempty(value.platform.arch) &&
    ["arm64", "x64", "other"].includes(value.platform.arch) &&
    object(value.capabilities)
  );
}

export function equalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => equalJson(v, b[i]));
  return (
    object(a) &&
    object(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((key) => Object.hasOwn(b, key) && equalJson(a[key], b[key]))
  );
}

function forbidden(reason: string): never {
  return failure(403, "environment_connect_not_authorized", reason);
}

function invalid(): never {
  return failure(502, "environment_endpoint_unavailable", "endpoint_response_invalid", {
    endpointFailure: "invalid_response",
  });
}

export async function connect(request: Request, env: Env, id: string, health: boolean) {
  const scope = health ? "environment:status" : "environment:connect";
  const { thumbprint } = await authenticateDpop(request, env, scope);
  let deviceId;
  if (!health) {
    const input = await body(request);
    const requested = input.clientProofKeyThumbprint ?? input.clientKeyThumbprint;
    if (
      requested !== thumbprint ||
      ("clientKeyThumbprint" in input && input.clientKeyThumbprint !== thumbprint) ||
      ("deviceId" in input && !nonempty(input.deviceId))
    ) {
      failure(401, "auth_invalid", "invalid_dpop", { dpopFailureReason: "key_mismatch" });
    }
    deviceId = input.deviceId;
  }
  const link = await getLink(env, id);
  if (!link?.credential_hash) forbidden("environment_link_not_found");
  const endpoint: unknown = JSON.parse(link.endpoint);
  if (!object(endpoint) || endpoint.providerKind !== "cloudflare_tunnel")
    forbidden("endpoint_provider_not_managed");
  const base = { environmentId: id, endpoint };
  const started = Date.now();
  const checkedAt = new Date(started).toISOString();
  if (!link.tunnel_id) {
    if (health)
      return json({ ...base, status: "offline", checkedAt, offlineReason: "tunnel_released" });
    forbidden("managed_endpoint_allocation_not_ready");
  }
  // Only an allocation created by the tunnel provider may select an outbound target.
  const allocation = await env.DB.prepare(
    "SELECT hostname FROM tunnel_allocations WHERE environment_id = ? AND tunnel_id = ? AND account_id = ? AND zone_id = ?",
  )
    .bind(id, link.tunnel_id, env.CF_ACCOUNT_ID, env.CF_ZONE_ID)
    .first<{ hostname: string }>();
  if (!allocation) forbidden("managed_endpoint_allocation_not_found");
  const host = allocation.hostname;
  if (
    !/^[a-z0-9.-]+$/u.test(host) ||
    !host.endsWith("." + env.TUNNEL_DOMAIN.trim().toLowerCase())
  ) {
    forbidden("managed_endpoint_hostname_invalid");
  }
  const origin = "https://" + host;
  if (endpoint.httpBaseUrl !== origin || endpoint.wsBaseUrl !== "wss://" + host)
    forbidden("managed_endpoint_mismatch");

  const nonce = crypto.randomUUID();
  const { token } = await sign(
    env,
    health ? "t3-cloud-health+jwt" : "t3-cloud-mint+jwt",
    {
      aud: "t3-env:" + id,
      environmentId: id,
      nonce,
      scope: [scope],
      ...(!health && { clientProofKeyThumbprint: thumbprint, cnf: { jkt: thumbprint }, deviceId }),
    },
    120,
  );
  const signal = AbortSignal.timeout(10_000);
  let result, endpointStatus;
  try {
    const response = await fetch(
      origin + (health ? "/api/t3-connect/health" : "/api/t3-connect/mint-credential"),
      {
        method: "POST",
        redirect: "manual",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proof: token }),
      },
    );
    endpointStatus = response.status;
    if (response.ok) result = await body(response);
    else await response.body?.cancel();
  } catch {
    // Network failures and malformed upstream content must never expose the upstream body.
  }
  if (!result) {
    const endpointFailure = signal.aborted
      ? "timeout"
      : endpointStatus === 530
        ? "tunnel_down"
        : endpointStatus === 502
          ? "origin_unreachable"
          : endpointStatus
            ? "invalid_response"
            : "unknown";
    const details = { endpointFailure, endpointStatus };
    if (health)
      return json({
        ...base,
        ...details,
        status: "offline",
        checkedAt,
        traceId: crypto.randomUUID(),
        error: "Managed endpoint health request failed.",
      });
    if (signal.aborted) failure(504, "environment_endpoint_timed_out");
    failure(502, "environment_endpoint_unavailable", "endpoint_request_failed", details);
  }
  const proof = await verify(
    env,
    result.proof,
    health ? "t3-env-health+jwt" : "t3-env-mint+jwt",
    { id, key: link.public_key },
    health ? 300 : 600,
  );
  if (!proof || proof.requestNonce !== nonce) invalid();
  if (health) {
    const time = nonempty(result.checkedAt) ? Date.parse(result.checkedAt) : NaN;
    if (
      result.environmentId !== id ||
      proof.status !== "online" ||
      result.status !== proof.status ||
      !Number.isFinite(time) ||
      time < started - 60000 ||
      time > Date.now() + 60000 ||
      proof.checkedAt !== result.checkedAt ||
      !descriptor(proof.descriptor, id) ||
      !equalJson(proof.descriptor, result.descriptor)
    )
      invalid();
    return json({
      ...base,
      status: "online",
      checkedAt: proof.checkedAt,
      descriptor: proof.descriptor,
    });
  }
  if (
    proof.clientProofKeyThumbprint !== thumbprint ||
    !nonempty(result.credential) ||
    result.credential !== proof.credential ||
    !nonempty(result.expiresAt) ||
    Math.floor(Date.parse(result.expiresAt) / 1000) !== proof.exp
  )
    invalid();
  // An unlink can commit while the environment is minting.
  if ((await getLink(env, id))?.credential_hash !== link.credential_hash)
    forbidden("environment_link_not_found");
  return json({ ...base, credential: proof.credential, expiresAt: result.expiresAt });
}
