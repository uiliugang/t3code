import type { Env } from "./types.ts";

interface Allocation {
  account_id: string;
  zone_id: string;
  hostname: string;
  tunnel_name: string;
  tunnel_id: string | null;
  lease: string;
}

interface Tunnel {
  id: string;
  name: string;
  deleted_at?: string | null;
}

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  comment?: string;
  proxied: boolean;
}

function localService(origin: string) {
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?\/?$/i.exec(origin);
  if (!match?.[1] || Number(match[2]) > 65535) throw new Error("Expected a loopback HTTP origin");
  return `http://${match[1].toLowerCase()}:${match[2] ?? "80"}`;
}

function newHostname(domain: string) {
  const hostname = `${crypto.randomUUID()}.${domain.trim().toLowerCase()}`;
  if (
    hostname.length > 253 ||
    hostname.split(".").length < 3 ||
    !hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  ) {
    throw new Error("Invalid TUNNEL_DOMAIN");
  }
  return hostname;
}

function resourceId(id: string) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9-]{1,63}$/.test(id)) {
    throw new Error("Invalid Cloudflare resource ID");
  }
  return id;
}

const activeConnections = new Error("Tunnel has active connections");

// All requests share a deadline shorter than the D1 lease, including response bodies.
function cloudflare(env: Env, signal: AbortSignal) {
  return async function request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    missingOk = false,
  ): Promise<T> {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      signal,
      redirect: "manual",
      headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch(() => null)) as {
      success: boolean;
      result: T;
      errors?: { code: number; message: string }[];
    } | null;
    if (response.status === 404 && data?.success === false && (missingOk || method === "DELETE"))
      return null as T;
    if (!response.ok || data?.success !== true) {
      const error = data?.errors?.[0];
      if (method === "DELETE" && error?.message?.includes("has active connections")) {
        throw activeConnections;
      }
      throw new Error(
        `Cloudflare API failed (HTTP ${response.status}, code ${error?.code ?? "unknown"})`,
      );
    }
    if (method === "GET" && data.result == null) throw new Error("Missing Cloudflare result");
    return data.result;
  };
}

async function claim(env: Env, environmentId: string, create: boolean) {
  const lease = crypto.randomUUID();
  const account = resourceId(env.CF_ACCOUNT_ID);
  const zone = resourceId(env.CF_ZONE_ID);
  const statement = create
    ? env.DB.prepare(
        `INSERT INTO tunnel_allocations (environment_id, account_id, zone_id, hostname, tunnel_name, lease, lease_until)
         VALUES (?, ?, ?, ?, ?, ?, unixepoch() + 90)
         ON CONFLICT(environment_id) DO UPDATE SET lease = excluded.lease, lease_until = excluded.lease_until
         WHERE lease_until <= unixepoch() RETURNING *`,
      ).bind(
        environmentId,
        account,
        zone,
        newHostname(env.TUNNEL_DOMAIN),
        `t3-${crypto.randomUUID()}`,
        lease,
      )
    : env.DB.prepare(
        `UPDATE tunnel_allocations SET lease = ?, lease_until = unixepoch() + 90
         WHERE environment_id = ? AND lease_until <= unixepoch() RETURNING *`,
      ).bind(lease, environmentId);
  const allocation = await statement.first<Allocation>();
  if (allocation) return allocation;
  if (
    !create &&
    !(await env.DB.prepare("SELECT 1 FROM tunnel_allocations WHERE environment_id = ?")
      .bind(environmentId)
      .first())
  )
    return null;
  throw new Error("Tunnel operation in progress, retry later");
}

async function persist(env: Env, row: Allocation, action: "save" | "release" | "delete") {
  const query = {
    save: "UPDATE tunnel_allocations SET tunnel_id = ?, tunnel_name = ?",
    release: "UPDATE tunnel_allocations SET lease = NULL, lease_until = 0",
    delete: "DELETE FROM tunnel_allocations",
  }[action];
  const values = action === "save" ? [row.tunnel_id, row.tunnel_name] : [];
  const statement = env.DB.prepare(`${query} WHERE hostname = ? AND lease = ? RETURNING 1`).bind(
    ...values,
    row.hostname,
    row.lease,
  );
  if (!(await statement.first())) throw new Error("Tunnel lease lost");
}

function resources(env: Env, row: Allocation, signal: AbortSignal) {
  if (row.account_id !== env.CF_ACCOUNT_ID || row.zone_id !== env.CF_ZONE_ID) {
    throw new Error("Tunnel allocation belongs to another Cloudflare account or zone");
  }
  const request = cloudflare(env, signal);
  const tunnels = `/accounts/${row.account_id}/cfd_tunnel`;
  const records = `/zones/${row.zone_id}/dns_records`;

  async function findTunnel() {
    // A create may have succeeded before we received or checkpointed its ID.
    if (!row.tunnel_id) {
      const matches = await request<Tunnel[]>(
        `${tunnels}?is_deleted=false&name=${encodeURIComponent(row.tunnel_name)}`,
      );
      if (!Array.isArray(matches) || matches.length > 1)
        throw new Error("Ambiguous tunnel allocation");
      return matches[0];
    }
    const tunnel = await request<Tunnel | null>(
      `${tunnels}/${resourceId(row.tunnel_id)}`,
      "GET",
      undefined,
      true,
    );
    return tunnel?.deleted_at ? null : tunnel;
  }

  function verify(tunnel: Tunnel) {
    if (
      tunnel.name !== row.tunnel_name ||
      (row.tunnel_id && row.tunnel_id !== tunnel.id) ||
      tunnel.deleted_at
    ) {
      throw new Error("Tunnel ownership mismatch");
    }
    return resourceId(tunnel.id);
  }

  async function dns(tunnelId: string, remove: boolean) {
    const expected = {
      type: "CNAME",
      name: row.hostname,
      content: `${tunnelId}.cfargotunnel.com`,
      comment: row.tunnel_name,
      proxied: true,
      ttl: 1,
    };
    const matches = await request<DnsRecord[]>(
      `${records}?type=CNAME&name=${encodeURIComponent(row.hostname)}`,
    );
    if (!Array.isArray(matches)) throw new Error("Invalid DNS record list");
    const record = matches[0];
    if (!record) {
      if (!remove) await request(records, "POST", expected);
      return;
    }
    if (
      matches.length !== 1 ||
      record.type !== expected.type ||
      record.name !== expected.name ||
      record.content !== expected.content ||
      record.comment !== expected.comment
    ) {
      if (!remove) throw new Error("Tunnel DNS record ownership mismatch");
      return;
    }
    const path = `${records}/${resourceId(record.id)}`;
    if (remove) await request(path, "DELETE");
    else if (!record.proxied) await request(path, "PATCH", { proxied: true });
  }
  return { request, tunnels, findTunnel, verify, dns };
}

export async function ensureTunnel(
  env: Env,
  environmentId: string,
  origin: string,
): Promise<{
  hostname: string;
  tunnelId: string;
  tunnelToken: string;
}> {
  const service = localService(origin);
  const signal = AbortSignal.timeout(60_000);
  const row = await claim(env, environmentId, true);
  if (!row) throw new Error("Tunnel reservation failed");
  try {
    const { request, tunnels, findTunnel, verify, dns } = resources(env, row, signal);
    if (row.hostname.split(".").slice(1).join(".") !== env.TUNNEL_DOMAIN.trim().toLowerCase()) {
      throw new Error("Tunnel allocation belongs to another domain");
    }
    let tunnel = await findTunnel();
    if (!tunnel) {
      if (row.tunnel_id) {
        await dns(row.tunnel_id, true);
        row.tunnel_id = null;
        row.tunnel_name = `t3-${crypto.randomUUID()}`;
        await persist(env, row, "save");
      }
      tunnel = await request<Tunnel>(tunnels, "POST", {
        name: row.tunnel_name,
        config_src: "cloudflare",
      });
    }
    const tunnelId = verify(tunnel);
    if (!row.tunnel_id) {
      row.tunnel_id = tunnelId;
      await persist(env, row, "save");
    }
    const { hostname } = row;
    await request(`${tunnels}/${tunnelId}/configurations`, "PUT", {
      config: { ingress: [{ hostname, service }, { service: "http_status:404" }] },
    });
    await dns(tunnelId, false);
    const tunnelToken = await request<string>(`${tunnels}/${tunnelId}/token`);
    if (typeof tunnelToken !== "string" || !tunnelToken.trim())
      throw new Error("Missing tunnel token");
    return { hostname, tunnelId, tunnelToken };
  } finally {
    await persist(env, row, "release");
  }
}

export async function deleteTunnel(
  env: Env,
  environmentId: string,
  keepHostname = false,
): Promise<void> {
  const signal = AbortSignal.timeout(60_000);
  const row = await claim(env, environmentId, false);
  if (!row) return;
  try {
    const { request, tunnels, findTunnel, verify, dns } = resources(env, row, signal);
    const tunnel = await findTunnel();
    const id = tunnel ? verify(tunnel) : row.tunnel_id;
    if (id) await dns(id, true);
    if (tunnel) {
      const path = `${tunnels}/${id}`;
      try {
        await request(path, "DELETE");
      } catch (error) {
        if (error !== activeConnections) throw error;
        // Revoke the old token before disconnecting clients so they cannot immediately reconnect.
        const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
        await request(path, "PATCH", { tunnel_secret: secret });
        await request(`${path}/connections`, "DELETE");
        await request(path, "DELETE");
      }
    }
    if (keepHostname) {
      row.tunnel_id = null;
      row.tunnel_name = `t3-${crypto.randomUUID()}`;
      await persist(env, row, "save");
      await persist(env, row, "release");
    } else {
      await persist(env, row, "delete");
    }
  } catch (error) {
    await persist(env, row, "release");
    throw error;
  }
}
