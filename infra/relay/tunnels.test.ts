import * as NodeAssert from "node:assert/strict";
import { it } from "vite-plus/test";

import { createTestDb, mockFetch } from "./testSupport.ts";
import { deleteTunnel, ensureTunnel } from "./tunnels.ts";
import type { Env } from "./types.ts";

const origin = "http://127.0.0.1:3773";
const tunnels = "/client/v4/accounts/account/cfd_tunnel";
const dns = "/client/v4/zones/zone/dns_records";

function setup() {
  const env: Env = {
    DB: createTestDb("tunnels.sql"),
    CF_ACCOUNT_ID: "account",
    CF_ZONE_ID: "zone",
    CF_API_TOKEN: "admin-secret",
    TUNNEL_DOMAIN: "example.com",
    RELAY_URL: "https://relay.example.com",
    RELAY_MASTER_KEY: "",
    RELAY_PRIVATE_KEY: "",
  };
  const state = {
    created: 0,
    tunnel: null as { name: string; id: string } | null,
    record: null as {
      name: string;
      id: string;
      content: string;
      proxied: boolean;
      comment: string;
    } | null,
    ingress: [] as unknown[],
    loseResponse: "",
    active: false,
    rotated: false,
    failDelete: false,
  };
  function ok(result: unknown) {
    return Response.json({ success: true, result });
  }
  const api = mockFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { origin, pathname: path, searchParams } = new URL(String(input));
    NodeAssert.equal(origin, "https://api.cloudflare.com");
    NodeAssert.equal(init?.redirect, "manual");
    NodeAssert.equal(new Headers(init?.headers).get("authorization"), "Bearer admin-secret");
    const body = JSON.parse(String(init?.body ?? "null"));
    const method = init?.method;
    if (path === tunnels && method === "GET") {
      return ok(state.tunnel?.name === searchParams.get("name") ? [state.tunnel] : []);
    }
    if (path === tunnels && method === "POST") {
      NodeAssert.equal(body.config_src, "cloudflare");
      state.tunnel = { name: body.name, id: `id-${++state.created}` };
      if (state.loseResponse === path) throw new Error("Connection lost");
      return ok(state.tunnel);
    }
    if (path === dns && method === "GET") {
      return ok(state.record?.name === searchParams.get("name") ? [state.record] : []);
    }
    if (path === dns && method === "POST") {
      NodeAssert.equal(state.record, null);
      state.record = { ...body, id: "record" };
      if (state.loseResponse === path) throw new Error("Connection lost");
      return ok(state.record);
    }
    if (path === `${dns}/record` && method === "DELETE") {
      state.record = null;
      return ok({ id: "record" });
    }
    if (path === `${dns}/record` && method === "PATCH") {
      state.record = { ...state.record, ...body };
      return ok(state.record);
    }
    const tunnel = `${tunnels}/id-${state.created}`;
    if (path === tunnel && method === "GET") {
      return state.tunnel ? ok(state.tunnel) : Response.json({ success: false }, { status: 404 });
    }
    if (path === `${tunnel}/configurations` && method === "PUT") {
      state.ingress = body.config.ingress;
      return ok(body);
    }
    if (path === `${tunnel}/token` && method === "GET") return ok("connector-secret");
    if (path === tunnel && method === "PATCH") {
      state.rotated = atob(body.tunnel_secret).length === 32;
      return ok(state.tunnel);
    }
    if (path === `${tunnel}/connections` && method === "DELETE" && state.rotated) {
      state.active = false;
      return ok(null);
    }
    if (path === tunnel && method === "DELETE") {
      if (state.failDelete || state.active) {
        const message = state.failDelete ? "admin-secret" : "Tunnel has active connections";
        return Response.json(
          { success: false, errors: [{ code: 1001, message }] },
          { status: 400 },
        );
      }
      state.tunnel = null;
      return ok(null);
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  return { api, env, state };
}

it("only exposes loopback HTTP services", async () => {
  const { env, api } = setup();
  for (const target of [
    "http://10.0.0.1:3773",
    "http://localhost@evil.com",
    "https://localhost:3773",
    "http://127.0.0.1:0",
    "http://[::1]:65536",
    "http://localhost/path",
    "http://localhost?x",
  ]) {
    await NodeAssert.rejects(ensureTunnel(env, "env", target), /loopback/);
  }
  NodeAssert.equal(api.mock.calls.length, 0);
});

it("serializes allocation and unlink, repairs ingress and DNS, and replaces lost tunnels in place", async () => {
  const { env, state } = setup();
  const pending = ensureTunnel(env, "env", origin);
  await NodeAssert.rejects(deleteTunnel(env, "env"), /in progress/);
  await NodeAssert.rejects(ensureTunnel(env, "env", origin), /in progress/);
  const first = await pending;
  NodeAssert.match(first.hostname, /^[a-z0-9-]+\.example\.com$/);
  NodeAssert.equal(first.tunnelToken, "connector-secret");
  NodeAssert.partialDeepStrictEqual(state.record, {
    name: first.hostname,
    content: "id-1.cfargotunnel.com",
    type: "CNAME",
    proxied: true,
  });
  NodeAssert.ok(state.record);
  state.record.proxied = false;
  const service = "http://[::1]:4000";
  NodeAssert.deepEqual(await ensureTunnel(env, "env", service), first);
  NodeAssert.deepEqual(state.ingress, [
    { hostname: first.hostname, service },
    { service: "http_status:404" },
  ]);
  NodeAssert.equal(state.record.proxied, true);
  state.tunnel = null;
  NodeAssert.deepEqual(await ensureTunnel(env, "env", origin), { ...first, tunnelId: "id-2" });
  NodeAssert.equal(state.record.content, "id-2.cfargotunnel.com");
});

it.each([tunnels, dns])(
  "recovers a lost POST response at %s without duplicate resources",
  async (path) => {
    const { env, state } = setup();
    state.loseResponse = path;
    await NodeAssert.rejects(ensureTunnel(env, "env", origin), /Connection lost/);
    NodeAssert.equal((await ensureTunnel(env, "env", origin)).tunnelId, "id-1");
    NodeAssert.equal(state.created, 1);
    NodeAssert.equal(state.record?.content, "id-1.cfargotunnel.com");
  },
);

it("never overwrites or removes a repurposed tunnel or DNS record", async () => {
  const { env, state } = setup();
  await ensureTunnel(env, "env", origin);
  NodeAssert.ok(state.tunnel);
  const name = state.tunnel.name;
  state.tunnel.name = "someone-else";
  await NodeAssert.rejects(deleteTunnel(env, "env"), /ownership mismatch/);
  NodeAssert.ok(state.record);
  state.tunnel.name = name;
  state.record.content = "different.example.com";
  await NodeAssert.rejects(ensureTunnel(env, "env", origin), /ownership mismatch/);
  await deleteTunnel(env, "env");
  NodeAssert.equal(state.record.content, "different.example.com");
  NodeAssert.equal(state.tunnel, null);
});

it("retries partial cleanup, revokes live connectors and forgets the allocation only on success", async () => {
  const { env, state } = setup();
  await ensureTunnel(env, "env", origin);
  state.failDelete = true;
  await NodeAssert.rejects(deleteTunnel(env, "env"), {
    message: "Cloudflare API failed (HTTP 400, code 1001)",
  });
  NodeAssert.equal(state.record, null);
  NodeAssert.equal(state.rotated, false);
  state.failDelete = false;
  state.active = true;
  await deleteTunnel(env, "env");
  await deleteTunnel(env, "env");
  NodeAssert.equal(state.tunnel, null);
  NodeAssert.equal(state.rotated, true);
  NodeAssert.equal(await env.DB.prepare("SELECT * FROM tunnel_allocations").first(), null);
});

it("CLI shutdown keeps the hostname for a fresh tunnel, unlink gives it up", async () => {
  const { env, state } = setup();
  const first = await ensureTunnel(env, "env", origin);
  await deleteTunnel(env, "env", true);
  NodeAssert.equal(state.record, null);
  NodeAssert.equal(state.tunnel, null);
  const next = await ensureTunnel(env, "env", origin);
  NodeAssert.equal(next.hostname, first.hostname);
  NodeAssert.notEqual(next.tunnelId, first.tunnelId);
  await deleteTunnel(env, "env");
  NodeAssert.notEqual((await ensureTunnel(env, "env", origin)).hostname, first.hostname);
});

it("recovers abandoned leases without touching resources under changed account settings", async () => {
  const { env, api } = setup();
  const first = await ensureTunnel(env, "env", origin);
  const calls = api.mock.calls.length;
  await env.DB.exec(
    "UPDATE tunnel_allocations SET lease = 'interrupted', lease_until = unixepoch() - 1",
  );
  await NodeAssert.rejects(
    deleteTunnel({ ...env, CF_ZONE_ID: "another-zone" }, "env"),
    /account or zone/,
  );
  await NodeAssert.rejects(
    ensureTunnel({ ...env, TUNNEL_DOMAIN: "another.org" }, "env", origin),
    /another domain/,
  );
  NodeAssert.equal(api.mock.calls.length, calls);
  NodeAssert.deepEqual(await ensureTunnel(env, "env", origin), first);
});
