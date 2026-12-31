import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import { it } from "vite-plus/test";

import { digest, now, publicPem, sign } from "./environmentProofs.ts";
import { handlePush } from "./push.ts";
import { createTestDb, mockFetch } from "./testSupport.ts";
import type { Env } from "./types.ts";

const mobile = "/v1/mobile/devices";
const registration = {
  platform: "android",
  androidApiLevel: 24,
  label: "Phone",
  deviceId: "phone",
  bundleId: "example.app",
  pushToken: "private-token",
  preferences: {
    notificationsEnabled: true,
    liveActivitiesEnabled: false,
    notifyOnCompletion: false,
    notifyOnFailure: true,
    notifyOnApproval: true,
    notifyOnInput: true,
  },
};
const rsa = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const service = (project: string) =>
  JSON.stringify({
    project_id: project,
    client_email: `sender@${project}.iam.gserviceaccount.com`,
    private_key: rsa.privateKey.export({ type: "pkcs8", format: "pem" }),
  });
const signingKey = () =>
  JSON.stringify(NodeCrypto.generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }));

async function setup() {
  const env = {
    DB: createTestDb("environments.sql", "push.sql", "sessions.sql"),
    RELAY_URL: "https://relay.example",
    RELAY_PRIVATE_KEY: signingKey(),
    FCM_SERVICE_ACCOUNT: service("android-test"),
  } as Env;
  await env.DB.prepare("INSERT INTO personal_sessions VALUES ('push-session', 'hash', ?)")
    .bind(now() + 1800)
    .run();
  const host = { ...env, RELAY_PRIVATE_KEY: signingKey() };
  await env.DB.prepare(`INSERT INTO environment_links
    (environment_id, linked_at, label, public_key, credential_hash, endpoint, notifications_enabled, live_activities_enabled)
    VALUES ('host', 'now', 'Host', ?, ?, '{}', 1, 0), ('revoked', 'now', 'Old', '', NULL, '{}', 1, 0)`)
    .bind(await publicPem(host), await digest("credential"))
    .run();

  const messages: { url: string; auth: string | null; payload: unknown }[] = [];
  let respond = async () => Response.json({ name: "message" });
  mockFetch(async (url: string, init: RequestInit) => {
    NodeAssert.equal(init.redirect, "manual");
    if (url === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(String(init.body)).get("assertion")!;
      const [header, claims, signature] = assertion.split(".");
      NodeAssert.ok(
        NodeCrypto.verify(
          "sha256",
          Buffer.from(`${header}.${claims}`),
          rsa.publicKey,
          Buffer.from(signature!, "base64url"),
        ),
      );
      const payload = JSON.parse(Buffer.from(claims!, "base64url").toString());
      NodeAssert.equal(payload.aud, url);
      NodeAssert.equal(payload.scope, "https://www.googleapis.com/auth/firebase.messaging");
      return Response.json({ access_token: payload.iss, expires_in: 3600 });
    }
    messages.push({
      url,
      auth: new Headers(init.headers).get("authorization"),
      payload: JSON.parse(String(init.body)),
    });
    return respond();
  });

  async function request(path: string, method: string, payload?: unknown, headers?: HeadersInit) {
    const tasks: Promise<unknown>[] = [];
    const req = new Request(env.RELAY_URL + path, {
      method,
      ...(headers ? { headers } : {}),
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    const result = await handlePush(req, env, async () => "personal", {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);
    NodeAssert.ok(result?.ok);
    return result.json();
  }

  const client = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { crv, kty, x, y } = client.publicKey.export({ format: "jwk" });
  const jwk = { crv, kty, x, y };
  const jkt = await digest(JSON.stringify(jwk));
  const { token } = await sign(
    env,
    "t3-relay-dpop-access+jwt",
    {
      sid: "push-session",
      client_id: "t3-mobile",
      scope: "mobile:registration",
      cnf: { jkt },
    },
    1800,
  );
  async function device(payload: unknown) {
    const method = payload ? "POST" : "DELETE";
    const path = payload ? mobile : mobile + "/phone";
    const part = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
    const claims = {
      htu: env.RELAY_URL + path,
      htm: method,
      ath: await digest(token),
      jti: crypto.randomUUID(),
      iat: now(),
    };
    const input = part({ alg: "ES256", typ: "dpop+jwt", jwk }) + "." + part(claims);
    const signature = NodeCrypto.sign("sha256", Buffer.from(input), {
      key: client.privateKey,
      dsaEncoding: "ieee-p1363",
    });
    return request(path, method, payload, {
      authorization: "DPoP " + token,
      dpop: input + "." + signature.toString("base64url"),
    });
  }

  async function publish(state?: unknown, sent = state) {
    const wake = state === undefined;
    const typ = wake ? "t3-env-activity-wake+jwt" : "t3-env-activity+jwt";
    const { token: proof } = await sign(
      host,
      typ,
      {
        iss: "t3-env:host",
        sub: "host",
        environmentId: "host",
        ...(wake ? {} : { threadId: "thread", state }),
      },
      300,
    );
    const path = wake ? "agent-activity/wake" : "threads/thread/agent-activity";
    return request(
      "/v1/environments/host/" + path,
      "POST",
      { proof, state: sent },
      { authorization: "Bearer credential" },
    );
  }

  return {
    env,
    request,
    device,
    publish,
    messages,
    reply: (fn: typeof respond) => {
      respond = fn;
    },
  };
}

it("only verified publishes and registration replay send the Android four-field wake", async () => {
  const { request, device, publish, messages } = await setup();
  await NodeAssert.rejects(request(mobile, "POST", registration), { status: 401 });
  await device(registration);
  NodeAssert.equal(messages.length, 1);
  const state = {
    environmentId: "host",
    threadId: "thread",
    threadTitle: "Secret",
    phase: "completed",
    headline: "Done",
    projectTitle: "Private",
    modelTitle: "Model",
    updatedAt: "2026-01-01T00:00:00Z",
    deepLink: "/private",
  };
  await NodeAssert.rejects(publish(state, null), { status: 401 });
  await publish(state);
  await publish();
  NodeAssert.equal(messages.length, 3);
  for (const message of messages) {
    NodeAssert.deepEqual(message, {
      url: "https://fcm.googleapis.com/v1/projects/android-test/messages:send",
      auth: "Bearer sender@android-test.iam.gserviceaccount.com",
      payload: {
        message: {
          token: registration.pushToken,
          android: { priority: "HIGH", ttl: "300s", restricted_package_name: "example.app" },
          data: {
            t3_kind: "agent_activity_wake",
            environment_id: "host",
            user_id: "personal",
            device_id: "phone",
          },
        },
      },
    });
  }
  NodeAssert.deepEqual(await request("/v1/client/devices", "GET"), { devices: [] });
  const list = await request("/v2/client/devices", "GET");
  NodeAssert.doesNotMatch(JSON.stringify(list), /private-token/);
  NodeAssert.equal(list.devices[0].notifications.notifyOnCompletion, false);
  await device(null);
  NodeAssert.deepEqual(await publish(), { ok: true, deliveries: [] });
});

it("project changes cannot repurpose a saved token or reuse the OAuth credential", async () => {
  const { env, device, publish, messages } = await setup();
  await device(registration);
  Object.assign(env, { FCM_SERVICE_ACCOUNT: service("other-project") });
  NodeAssert.deepEqual(await publish(), { ok: true, deliveries: [] });
  await NodeAssert.rejects(device(registration), { status: 409 });
  await device({ ...registration, pushToken: "other-token" });
  NodeAssert.equal(messages[1]?.auth, "Bearer sender@other-project.iam.gserviceaccount.com");
  Object.assign(env, { FCM_SERVICE_ACCOUNT: undefined });
  NodeAssert.deepEqual(await publish(), { ok: true, deliveries: [] });
  NodeAssert.equal(messages.length, 2);
});

it("disabled channels suppress wakes and stale UNREGISTERED replies cannot clear a rotated token", async () => {
  const { env, device, publish, messages, reply, request } = await setup();
  await device({
    ...registration,
    preferences: {
      ...registration.preferences,
      notificationsEnabled: false,
      liveActivitiesEnabled: true,
    },
  });
  await publish();
  NodeAssert.equal(messages.length, 0);
  await env.DB.exec("UPDATE environment_links SET live_activities_enabled=1");
  await device({ ...registration, pushToken: undefined });
  NodeAssert.equal(messages.length, 1);
  const unregistered = () =>
    Response.json(
      {
        error: {
          details: [
            {
              "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
              errorCode: "UNREGISTERED",
            },
          ],
        },
      },
      { status: 404 },
    );
  reply(async () => {
    await env.DB.exec("UPDATE android_devices SET push_token='rotated'");
    return unregistered();
  });
  await publish();
  reply(async () => unregistered());
  NodeAssert.equal((await publish()).deliveries[0].ok, false);
  NodeAssert.deepEqual(await publish(), { ok: true, deliveries: [] });
  const list = await request("/v2/client/devices", "GET");
  NodeAssert.equal(list.devices[0].notifications.enabled, false);
});
