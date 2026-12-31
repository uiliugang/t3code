import {
  digest,
  issuer,
  json,
  now,
  requireSession,
  sign,
  unauthorized,
  verify,
} from "./environmentProofs.ts";
import { handleEnvironments } from "./environments.ts";
import { handlePush } from "./push.ts";
import type { Env, ExecutionContext } from "./types.ts";

const sessionType = "personal-relay-session+jwt";
const sessionLifetime = 30 * 24 * 60 * 60;

function bearer(request: Request) {
  const match = /^Bearer ([^\s]+)$/iu.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? unauthorized("missing_bearer");
}

async function authenticate(env: Env, token: string) {
  const claims = await verify(env, token, sessionType, "relay");
  await requireSession(env, claims?.sid);
  return "personal";
}

async function login(env: Env, key: string) {
  if (!env.RELAY_MASTER_KEY || env.RELAY_MASTER_KEY.length < 32)
    throw new Error("Missing relay key");
  const [expected, supplied] = await Promise.all([digest(env.RELAY_MASTER_KEY), digest(key)]);
  if (expected !== supplied) unauthorized("invalid_bearer");
  const refreshToken = "pr_" + (crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "");
  const fcmProjectId = env.FCM_SERVICE_ACCOUNT?.trim()
    ? JSON.parse(env.FCM_SERVICE_ACCOUNT).project_id
    : null;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM personal_sessions WHERE expires<=?").bind(now()),
    env.DB.prepare("INSERT INTO personal_sessions (id, token_hash, expires) VALUES (?, ?, ?)").bind(
      crypto.randomUUID(),
      await digest(refreshToken),
      now() + sessionLifetime,
    ),
  ]);
  return json({ accountId: "personal", refreshToken, fcmProjectId });
}

async function dispatch(request: Request, env: Env, ctx: ExecutionContext) {
  const { pathname: path, origin } = new URL(request.url);
  if (origin !== issuer(env) || !origin.startsWith("https://"))
    return new Response(null, { status: 421 });
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (request.method === "GET" && path === "/health") return json({ ok: true, service: "relay" });
  if (request.method === "POST") {
    if (path === "/v1/personal/login") return login(env, bearer(request));
    if (path === "/v1/personal/logout") {
      await env.DB.prepare("DELETE FROM personal_sessions WHERE token_hash=?")
        .bind(await digest(bearer(request)))
        .run();
      return json({ ok: true });
    }
    if (path === "/v1/personal/refresh") {
      const row = await env.DB.prepare(
        "SELECT id FROM personal_sessions WHERE token_hash=? AND expires>?",
      )
        .bind(await digest(bearer(request)), now())
        .first<{ id: string }>();
      if (!row) unauthorized("invalid_bearer");
      const { token } = await sign(env, sessionType, { sid: row.id }, 300);
      return json({ accessToken: token });
    }
  }
  const authorize = (token?: string) => authenticate(env, token ?? bearer(request));
  if (request.method === "GET" && path === "/v1/client/t3chat-link") {
    await authorize();
    return json({ available: false, link: null });
  }
  if (request.method === "GET" && path === "/v1/client/host-requests") {
    await authorize();
    return json({ requests: [] });
  }
  return (
    (await handlePush(request, env, authorize, ctx)) ??
    (await handleEnvironments(request, env, authorize, ctx)) ??
    new Response(null, { status: 404 })
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const origin = request.headers.get("origin");
    if (
      origin &&
      origin !== issuer(env) &&
      !env.ALLOWED_ORIGINS?.split(",").some((v) => v.trim() === origin)
    ) {
      return new Response(null, { status: 403 });
    }
    let response: Response;
    try {
      response = await dispatch(request, env, ctx);
    } catch (error) {
      response =
        error instanceof Response
          ? error
          : json(
              {
                _tag: "RelayInternalError",
                code: "internal_error",
                reason: "internal_error",
                traceId: crypto.randomUUID(),
              },
              500,
            );
    }
    response.headers.set("Cache-Control", "no-store");
    if (origin) {
      response.headers.set("Vary", "Origin");
      response.headers.set("Access-Control-Allow-Origin", origin);
      response.headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      response.headers.set(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, DPoP, traceparent, tracestate, baggage",
      );
    }
    return response;
  },
};
