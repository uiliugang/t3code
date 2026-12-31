import type { Env } from "./types.ts";

type Fields = Record<string, unknown>;
export type Authenticate = (subjectToken?: string) => Promise<string>;
export const now = () => Math.floor(Date.now() / 1000);
export const issuer = (env: Env) => env.RELAY_URL.trim().replace(/\/+$/u, "");
export const object = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value === value.trim();

export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function failure(status: number, code: string, reason?: string, details?: Fields): never {
  const name = code
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  throw json(
    {
      _tag: code === "internal_error" ? "RelayInternalError" : `Relay${name}Error`,
      code,
      reason,
      traceId: crypto.randomUUID(),
      ...details,
    },
    status,
  );
}

export function unauthorized(reason = "not_authorized"): never {
  return failure(401, "auth_invalid", reason);
}

export async function readText(message: Request | Response) {
  const reader = message.body?.getReader();
  if (!reader) throw new Response(null, { status: 400 });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let result = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return result + decoder.decode();
    size += value.byteLength;
    if (size > 128 * 1024) {
      await reader.cancel();
      throw new Response(null, { status: 413 });
    }
    result += decoder.decode(value, { stream: true });
  }
}

export async function body(message: Request | Response): Promise<Fields> {
  try {
    const value: unknown = JSON.parse(await readText(message));
    if (object(value)) return value;
  } catch (error) {
    if (error instanceof Response) throw error;
  }
  throw new Response(null, { status: 400 });
}

const encoder = new TextEncoder();
function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}
function decode(value: string) {
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
  if (encode(bytes) !== value) throw new Error("Noncanonical base64url");
  return bytes;
}
export async function digest(text: string) {
  return encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

function compact(token: unknown) {
  if (!nonempty(token) || token.length > 64000) return null;
  const [a, b, c, ...extra] = token.split(".");
  if (!a || !b || !c || extra.length) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const header: unknown = JSON.parse(decoder.decode(decode(a)));
  const claims: unknown = JSON.parse(decoder.decode(decode(b)));
  if (!object(header) || !object(claims) || "crit" in header || "b64" in header) return null;
  const signature = decode(c);
  if (signature.length !== 64) return null;
  return { header, claims, signature, data: encoder.encode(`${a}.${b}`) };
}

async function relayPublicKey(env: Env) {
  const { kty, crv, x } = JSON.parse(env.RELAY_PRIVATE_KEY) as JsonWebKey;
  if (kty !== "OKP" || crv !== "Ed25519" || !x) throw new Error("Invalid relay signing key");
  return crypto.subtle.importKey("jwk", { kty, crv, x }, "Ed25519", true, ["verify"]);
}

export async function publicPem(env: Env) {
  const bytes = new Uint8Array(await crypto.subtle.exportKey("spki", await relayPublicKey(env)));
  return `-----BEGIN PUBLIC KEY-----\n${btoa(String.fromCharCode(...bytes))}\n-----END PUBLIC KEY-----`;
}

export async function sign(env: Env, typ: string, claims: Fields, ttl: number) {
  const key = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(env.RELAY_PRIVATE_KEY),
    "Ed25519",
    false,
    ["sign"],
  );
  const iat = now();
  const payload = {
    iss: issuer(env),
    aud: issuer(env),
    sub: "personal",
    jti: crypto.randomUUID(),
    iat,
    exp: iat + ttl,
    ...claims,
  };
  const part = (value: unknown) => encode(encoder.encode(JSON.stringify(value)));
  const input = `${part({ alg: "EdDSA", typ })}.${part(payload)}`;
  const signature = await crypto.subtle.sign("Ed25519", key, encoder.encode(input));
  return {
    token: `${input}.${encode(new Uint8Array(signature))}`,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
  };
}

type Verified = Fields & { jti: string; exp: number };
export async function verify(
  env: Env,
  token: unknown,
  typ: string,
  source: "relay" | "link" | { id: string; key: string },
  ttl = 300,
): Promise<Verified | null> {
  try {
    const jwt = compact(token);
    if (!jwt || jwt.header.typ !== typ || jwt.header.alg !== "EdDSA") return null;
    const { claims, data, signature } = jwt;
    const { iat, exp, jti } = claims;
    if (
      !nonempty(jti) ||
      jti.length > 256 ||
      typeof iat !== "number" ||
      !Number.isSafeInteger(iat) ||
      typeof exp !== "number" ||
      !Number.isSafeInteger(exp) ||
      exp <= iat ||
      exp - iat > ttl ||
      iat > now() + 60 ||
      ("nbf" in claims && (typeof claims.nbf !== "number" || claims.nbf > now())) ||
      claims.aud !== issuer(env)
    )
      return null;
    let key: CryptoKey;
    if (source === "relay") {
      if (claims.iss !== issuer(env) || claims.sub !== "personal") return null;
      key = await relayPublicKey(env);
    } else {
      const id = source === "link" ? claims.environmentId : source.id;
      const pem = source === "link" ? claims.environmentPublicKey : source.key;
      if (
        !nonempty(id) ||
        !nonempty(pem) ||
        claims.environmentId !== id ||
        claims.iss !== `t3-env:${id}` ||
        claims.sub !== id
      )
        return null;
      const match =
        /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=]+)\r?\n-----END PUBLIC KEY-----$/u.exec(
          pem,
        );
      if (!match?.[1]) return null;
      const bytes = Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0));
      if (btoa(String.fromCharCode(...bytes)) !== match[1]) return null;
      key = await crypto.subtle.importKey("spki", bytes, "Ed25519", false, ["verify"]);
    }
    if (!(await crypto.subtle.verify("Ed25519", key, signature, data))) return null;
    if (exp <= now()) {
      if (source === "link") failure(401, "environment_link_proof_expired");
      if (typ === "t3-env-activity+jwt" || typ === "t3-env-activity-wake+jwt") {
        failure(401, "agent_activity_publish_proof_expired");
      }
      return null;
    }
    return { ...claims, jti, exp };
  } catch (error) {
    if (error instanceof Response) throw error;
    return null;
  }
}

export async function consume(
  env: Env,
  namespace: string,
  { jti, exp }: { jti: string; exp: number },
) {
  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO environment_nonces(namespace, jti, expires) VALUES (?, ?, ?)",
  )
    .bind(namespace, jti, exp)
    .run();
  if (!result.meta.changes) return false;
  await env.DB.prepare("DELETE FROM environment_nonces WHERE expires <= ?")
    .bind(now() - 60)
    .run();
  return true;
}

const accessType = "urn:ietf:params:oauth:token-type:access_token";
const grant = "urn:ietf:params:oauth:grant-type:token-exchange";
const tokenPath = "/v1/client/dpop-token";
const accessTyp = "t3-relay-dpop-access+jwt";
const accessTTL = 1800;
const scopes = ["environment:connect", "environment:status", "mobile:registration"] as const;
type Scope = (typeof scopes)[number];

export function metadata(env: Env, path: string) {
  const common = { scopes_supported: scopes, dpop_signing_alg_values_supported: ["ES256"] };
  if (path === "/.well-known/oauth-authorization-server") {
    return json({
      ...common,
      issuer: issuer(env),
      token_endpoint: issuer(env) + tokenPath,
      grant_types_supported: [grant],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }
  if (path === "/.well-known/oauth-protected-resource") {
    return json({
      ...common,
      resource: issuer(env),
      authorization_servers: [issuer(env)],
      dpop_bound_access_tokens_required: true,
    });
  }
  return null;
}

function invalidDpop(dpopFailureReason = "invalid_proof"): never {
  return failure(401, "auth_invalid", "invalid_dpop", { dpopFailureReason });
}

async function dpop(request: Request, env: Env, binding?: { token: string; thumbprint: string }) {
  let thumbprint, jti, iat;
  try {
    const jwt = compact(request.headers.get("dpop"));
    if (!jwt || jwt.header.typ !== "dpop+jwt" || jwt.header.alg !== "ES256") invalidDpop();
    const { jwk } = jwt.header;
    if (
      !object(jwk) ||
      "d" in jwk ||
      jwk.kty !== "EC" ||
      jwk.crv !== "P-256" ||
      !nonempty(jwk.x) ||
      !nonempty(jwk.y) ||
      decode(jwk.x).length !== 32 ||
      decode(jwk.y).length !== 32
    )
      invalidDpop();
    const publicKey = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
    const key = await crypto.subtle.importKey(
      "jwk",
      publicKey,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    if (
      !(await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        jwt.signature,
        jwt.data,
      ))
    )
      invalidDpop();
    thumbprint = await digest(JSON.stringify(publicKey));
    const { htm, htu, ath } = jwt.claims;
    jti = jwt.claims.jti;
    iat = jwt.claims.iat;
    if (!nonempty(jti) || jti.length > 256 || typeof iat !== "number" || !Number.isSafeInteger(iat))
      invalidDpop();
    if (Math.abs(now() - iat) > 300) invalidDpop("time_window");
    if (htm !== request.method || htu !== issuer(env) + new URL(request.url).pathname)
      invalidDpop("request_mismatch");
    if (binding && binding.thumbprint !== thumbprint) invalidDpop("key_mismatch");
    if (binding && ath !== (await digest(binding.token))) invalidDpop("token_mismatch");
  } catch (error) {
    if (error instanceof Response) throw error;
    return invalidDpop();
  }
  if (!(await consume(env, "dpop:" + thumbprint, { jti, exp: iat + 301 }))) invalidDpop("replay");
  return thumbprint;
}

export async function exchange(request: Request, env: Env, authenticate: Authenticate) {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
    "application/x-www-form-urlencoded"
  )
    unauthorized();
  const form = new URLSearchParams(await readText(request));
  const field = (name: string) => {
    const values = form.getAll(name);
    if (values.length !== 1 || !nonempty(values[0])) unauthorized();
    return values[0];
  };
  const client_id = field("client_id");
  const requested = [...new Set(field("scope").split(" "))];
  if (
    field("grant_type") !== grant ||
    field("requested_token_type") !== accessType ||
    field("subject_token_type") !== "urn:ietf:params:oauth:token-type:jwt" ||
    field("resource") !== issuer(env) ||
    (client_id !== "t3-web" && client_id !== "t3-mobile") ||
    requested.some(
      (scope) =>
        !scopes.some((s) => s === scope) ||
        (client_id === "t3-web" && scope === "mobile:registration"),
    )
  )
    unauthorized();
  const subject = field("subject_token");
  if ((await authenticate(subject)) !== "personal") unauthorized();
  // Carry the verified session into the longer-lived token so logout revokes both.
  const sid = compact(subject)?.claims.sid;
  if (!nonempty(sid)) unauthorized("invalid_bearer");
  const jkt = await dpop(request, env);
  const scope = requested.join(" ");
  const { token } = await sign(env, accessTyp, { sid, client_id, scope, cnf: { jkt } }, accessTTL);
  return json({
    access_token: token,
    issued_token_type: accessType,
    token_type: "DPoP",
    expires_in: accessTTL,
    scope,
  });
}

export async function requireSession(env: Env, sid: unknown) {
  if (!nonempty(sid)) unauthorized("invalid_bearer");
  const session = await env.DB.prepare("SELECT 1 FROM personal_sessions WHERE id=? AND expires>?")
    .bind(sid, now())
    .first();
  if (!session) unauthorized("invalid_bearer");
}

export async function authenticateDpop(request: Request, env: Env, scope: Scope) {
  const token = /^DPoP ([^\s]+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) invalidDpop();
  const claims = await verify(env, token, accessTyp, "relay", accessTTL);
  if (
    !claims ||
    !object(claims.cnf) ||
    !nonempty(claims.cnf.jkt) ||
    !nonempty(claims.scope) ||
    !claims.scope.split(" ").includes(scope)
  )
    unauthorized();
  await requireSession(env, claims.sid);
  const thumbprint = await dpop(request, env, { token, thumbprint: claims.cnf.jkt });
  return { userId: "personal", thumbprint };
}
