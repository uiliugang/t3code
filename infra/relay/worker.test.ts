import * as NodeCrypto from "node:crypto";
import { expect, it } from "vite-plus/test";

import {
  loginPersonalRelay,
  logoutPersonalRelay,
  parsePersonalRelaySession,
  readPersonalRelayToken,
} from "../../packages/shared/src/personalRelay.ts";
import { createTestDb } from "./testSupport.ts";
import worker from "./worker.ts";

const relayUrl = "https://relay.example.com";
const key = "test-key".repeat(5);
function setup() {
  const env = {
    DB: createTestDb("sessions.sql", "environments.sql"),
    RELAY_URL: relayUrl,
    RELAY_MASTER_KEY: key,
    RELAY_PRIVATE_KEY: JSON.stringify(
      NodeCrypto.generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }),
    ),
    CF_ACCOUNT_ID: "test",
    CF_ZONE_ID: "test",
    CF_API_TOKEN: "test",
    TUNNEL_DOMAIN: "example.com",
    ALLOWED_ORIGINS: "https://web.example.com",
  };
  const request: typeof fetch = async (input, init) =>
    worker.fetch(new Request(input, init), env, { waitUntil() {} });
  return { request, env };
}

it("revokes only the signed-out session and rejects refresh tokens as access tokens", async () => {
  const { request, env } = setup();
  const list = (token: string) =>
    request(relayUrl + "/v1/environments", { headers: { authorization: "Bearer " + token } });
  await expect(loginPersonalRelay(relayUrl, "bad-key", request)).rejects.toThrow();
  const session = await loginPersonalRelay(relayUrl, key, request);
  const other = await loginPersonalRelay(relayUrl, key, request);
  expect(parsePersonalRelaySession(JSON.stringify(session))).toEqual(session);
  expect(
    JSON.stringify(await env.DB.prepare("SELECT * FROM personal_sessions").all()),
  ).not.toContain(session.refreshToken);
  expect((await list(session.refreshToken)).status).toBe(401);
  const token = await readPersonalRelayToken(session, request);
  expect((await list(token)).status).toBe(200);
  await logoutPersonalRelay(session, request);
  expect((await list(token)).status).toBe(401);
  await expect(readPersonalRelayToken(session, request)).rejects.toThrow();
  expect((await list(await readPersonalRelayToken(other, request))).status).toBe(200);
});

it("keeps personal credentials off official, redirected, untrusted or insecure origins", async () => {
  const { request } = setup();
  let requests = 0;
  const redirect: typeof fetch = async (_, init) => {
    requests++;
    expect(init?.redirect).toBe("error");
    expect(init?.credentials).toBe("omit");
    return Response.redirect("https://relay.t3.codes");
  };
  for (const url of ["https://relay.t3.codes", "http://example.com", relayUrl + "/path"]) {
    await expect(loginPersonalRelay(url, key, redirect)).rejects.toThrow();
  }
  expect(requests).toBe(0);
  await expect(loginPersonalRelay(relayUrl, key, redirect)).rejects.toThrow();
  const preflight = (origin: string) =>
    request(relayUrl + "/v1/personal/login", { method: "OPTIONS", headers: { origin } });
  expect((await preflight("https://web.example.com.evil.example")).status).toBe(403);
  expect(
    (await preflight("https://web.example.com")).headers.get("Access-Control-Allow-Origin"),
  ).toBe("https://web.example.com");
});
