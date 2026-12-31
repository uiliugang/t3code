import { authenticateDpop, authenticateEnvironment, verifyActivityProof } from "./environments.ts";
import { body, failure, json, nonempty, now, object } from "./environmentProofs.ts";
import type { Env, ExecutionContext } from "./types.ts";

const tokenUrl = "https://oauth2.googleapis.com/token";
const encoder = new TextEncoder();
let cached: { secret: string; token: string; expires: number } | undefined;

function account(env: Env) {
  const secret = env.FCM_SERVICE_ACCOUNT;
  if (!secret?.trim()) return null;
  const value: unknown = JSON.parse(secret);
  if (
    !object(value) ||
    !nonempty(value.project_id) ||
    !nonempty(value.client_email) ||
    typeof value.private_key !== "string" ||
    !value.private_key.trim() ||
    !/^[a-z0-9-]+$/u.test(value.project_id)
  ) {
    throw new Error("Invalid FCM service account");
  }
  return { secret, project: value.project_id, email: value.client_email, key: value.private_key };
}

type Account = NonNullable<ReturnType<typeof account>>;

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

async function authorize(service: Account, signal: AbortSignal) {
  if (cached?.secret === service.secret && cached.expires > now()) return cached.token;
  const pem = service.key.replace(/-----\w+ PRIVATE KEY-----|\s/gu, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const iat = now();
  const part = (data: unknown) => base64Url(encoder.encode(JSON.stringify(data)));
  const claims = {
    iss: service.email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: tokenUrl,
    iat,
    exp: iat + 3600,
  };
  const input = `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(input));
  const response = await fetch(tokenUrl, {
    method: "POST",
    redirect: "manual",
    signal,
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${input}.${base64Url(new Uint8Array(signature))}`,
    }),
  });
  const result: unknown = await response.json();
  if (!response.ok || !object(result) || !nonempty(result.access_token)) {
    throw new Error("FCM authorization failed");
  }
  const ttl = typeof result.expires_in === "number" ? Math.min(3600, result.expires_in) : 0;
  cached = { secret: service.secret, token: result.access_token, expires: iat + ttl - 60 };
  return result.access_token;
}

type Target = {
  environment_id: string;
  device_id: string;
  push_token: string;
  bundle_id: string | null;
};

async function send(
  env: Env,
  service: Account,
  userId: string,
  target: Target,
  token: string,
  signal: AbortSignal,
) {
  // ActivityWake.kt accepts exactly these four keys. The phone fetches private details over Noise.
  const data = {
    t3_kind: "agent_activity_wake",
    environment_id: target.environment_id,
    device_id: target.device_id,
    user_id: userId,
  };
  const response = await fetch(
    `https://fcm.googleapis.com/v1/projects/${service.project}/messages:send`,
    {
      method: "POST",
      redirect: "manual",
      signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: {
          token: target.push_token,
          data,
          android: {
            priority: "HIGH",
            ttl: "300s",
            ...(target.bundle_id ? { restricted_package_name: target.bundle_id } : {}),
          },
        },
      }),
    },
  );
  if (response.ok) {
    await response.body?.cancel();
  } else {
    if (response.status === 401 && cached?.token === token) cached = undefined;
    const result: unknown = await response.json();
    const details = object(result) && object(result.error) && result.error.details;
    if (
      Array.isArray(details) &&
      details.some(
        (d) =>
          object(d) &&
          d["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
          d.errorCode === "UNREGISTERED",
      )
    ) {
      await env.DB.prepare(`UPDATE android_devices SET push_token = NULL
        WHERE user_id = ? AND device_id = ? AND project_id = ? AND push_token = ?`)
        .bind(userId, target.device_id, service.project, target.push_token)
        .run();
    } else if (response.status === 401 || response.status === 429 || response.status >= 500) {
      throw new Error("FCM temporarily unavailable");
    }
  }
  return {
    deviceId: target.device_id,
    kind: "push_notification",
    ok: response.ok,
    apnsStatus: null,
    apnsReason: null,
    apnsId: null,
  };
}

async function wake(
  env: Env,
  service: Account,
  userId: string,
  filter: { deviceId: string } | { environmentId: string },
) {
  const replay = "deviceId" in filter;
  const { results } = await env.DB.prepare(`SELECT environment_id, device_id, push_token, bundle_id
    FROM android_devices CROSS JOIN environment_links
    WHERE user_id = ? AND project_id = ? AND push_token IS NOT NULL AND credential_hash IS NOT NULL
      AND ${replay ? "device_id" : "environment_id"} = ?
      AND ((notifications_enabled AND json_extract(device_json, '$.notifications.enabled'))
        OR (live_activities_enabled AND json_extract(device_json, '$.liveActivities.enabled')))`)
    .bind(userId, service.project, replay ? filter.deviceId : filter.environmentId)
    .all<Target>();
  if (!results.length) return [];
  // The host retries failed wakes and times out after ten seconds.
  const signal = AbortSignal.timeout(8000);
  const token = await authorize(service, signal);
  const deliveries = await Promise.allSettled(
    results.map((target) => send(env, service, userId, target, token, signal)),
  );
  return deliveries.map((result) => {
    if (result.status === "rejected") failure(500, "internal_error", "upstream_unavailable");
    return result.value;
  });
}

function invalid(): never {
  throw new Response(null, { status: 400 });
}

function pathId(segment: string) {
  try {
    const value = decodeURIComponent(segment);
    if (nonempty(value) && value.length <= 256) return value;
  } catch {
    return invalid();
  }
  return invalid();
}

async function register(request: Request, env: Env, userId: string, ctx: ExecutionContext) {
  const input = await body(request);
  const { deviceId, label, androidApiLevel, appVersion, bundleId, pushToken, preferences } = input;
  if (
    input.platform !== "android" ||
    !nonempty(deviceId) ||
    deviceId.length > 256 ||
    !nonempty(label) ||
    typeof androidApiLevel !== "number" ||
    !Number.isInteger(androidApiLevel) ||
    androidApiLevel < 24 ||
    input.iosMajorVersion !== undefined ||
    input.apsEnvironment !== undefined ||
    input.pushToStartToken !== undefined ||
    (appVersion !== undefined && !nonempty(appVersion)) ||
    (bundleId !== undefined && !nonempty(bundleId)) ||
    (pushToken !== undefined && !nonempty(pushToken)) ||
    !object(preferences) ||
    ![
      "notificationsEnabled",
      "liveActivitiesEnabled",
      "notifyOnApproval",
      "notifyOnInput",
      "notifyOnCompletion",
      "notifyOnFailure",
    ].every((field) => typeof preferences[field] === "boolean")
  )
    invalid();

  const service = account(env);
  if (!service) return json({ ok: true });
  const device = {
    deviceId,
    label,
    platform: "android",
    androidApiLevel,
    iosMajorVersion: null,
    appVersion: appVersion ?? null,
    notifications: {
      enabled: preferences.notificationsEnabled,
      notifyOnApproval: preferences.notifyOnApproval,
      notifyOnInput: preferences.notifyOnInput,
      notifyOnCompletion: preferences.notifyOnCompletion,
      notifyOnFailure: preferences.notifyOnFailure,
    },
    liveActivities: { enabled: preferences.liveActivitiesEnabled },
    updatedAt: new Date().toISOString(),
  };
  // FCM tokens are opaque. Preserve a missing token only for the same project and app,
  // and never reassign a known token when the service account switches projects.
  const result =
    await env.DB.prepare(`WITH registration(uid, did, project, token, bundle, device) AS (
      VALUES (?, ?, ?, ?, ?, ?)
    )
    INSERT OR REPLACE INTO android_devices (user_id, device_id, project_id, push_token, bundle_id, device_json)
    SELECT uid, did, project, coalesce(token, old.push_token), coalesce(bundle, old.bundle_id), device
    FROM registration LEFT JOIN android_devices old
      ON old.user_id = uid AND old.device_id = did AND old.project_id = project
      AND (bundle IS NULL OR old.bundle_id = bundle)
    WHERE NOT EXISTS (SELECT 1 FROM android_devices WHERE push_token = token AND project_id <> project)`)
      .bind(
        userId,
        deviceId,
        service.project,
        pushToken ?? null,
        bundleId ?? null,
        JSON.stringify(device),
      )
      .run();
  if (!result.meta.changes) throw new Response(null, { status: 409 });
  ctx.waitUntil(
    wake(env, service, userId, { deviceId }).catch(() => {
      console.warn("Android activity replay failed");
    }),
  );
  return json({ ok: true });
}

export async function handlePush(
  request: Request,
  env: Env,
  authenticate: () => Promise<string>,
  ctx: ExecutionContext,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (
    request.method === "GET" &&
    (path === "/v1/client/devices" || path === "/v2/client/devices")
  ) {
    const userId = await authenticate();
    // The v1 response is iOS-only.
    const service = account(env);
    if (!service || path === "/v1/client/devices") return json({ devices: [] });
    const { results } = await env.DB.prepare(`SELECT CASE WHEN push_token IS NULL
      THEN json_set(device_json, '$.notifications.enabled', json('false'))
      ELSE device_json END AS device_json
      FROM android_devices WHERE user_id = ? AND project_id = ?`)
      .bind(userId, service.project)
      .all<{ device_json: string }>();
    return json({ devices: results.map((row) => JSON.parse(row.device_json)) });
  }
  if (request.method === "POST" && path === "/v1/mobile/devices") {
    const { userId } = await authenticateDpop(request, env, "mobile:registration");
    return register(request, env, userId, ctx);
  }
  const device = /^\/v1\/mobile\/devices\/([^/]+)$/u.exec(path);
  if (request.method === "DELETE" && device?.[1]) {
    const { userId } = await authenticateDpop(request, env, "mobile:registration");
    await env.DB.prepare("DELETE FROM android_devices WHERE user_id = ? AND device_id = ?")
      .bind(userId, pathId(device[1]))
      .run();
    return json({ ok: true });
  }
  const activity =
    /^\/v1\/environments\/([^/]+)\/(?:agent-activity\/wake|threads\/([^/]+)\/agent-activity)$/u.exec(
      path,
    );
  if (request.method !== "POST" || !activity?.[1]) return null;
  const environmentId = pathId(activity[1]);
  const userId = await authenticateEnvironment(request, env, environmentId);
  const { proof, state } = await body(request);
  if (!nonempty(proof)) invalid();
  await verifyActivityProof(
    env,
    environmentId,
    proof,
    activity[2] ? { threadId: pathId(activity[2]), state } : undefined,
  );
  const service = account(env);
  const deliveries = service ? await wake(env, service, userId, { environmentId }) : [];
  return json({ ok: true, deliveries });
}
