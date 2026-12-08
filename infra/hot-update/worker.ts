export interface WorkerEnv {
  readonly GITHUB_REPO?: string;
  readonly LIVE_TAG?: string;
  readonly CACHE_TTL_SECONDS?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

interface ExpoEnvelope {
  readonly kind: "manifest" | "rollback";
  readonly updateId?: string;
  readonly signature: string;
  readonly body: string;
}

const DEFAULT_GITHUB_REPO = "uiliugang/t3code";
const DEFAULT_LIVE_TAG = "hot-update-live";
const DEFAULT_CACHE_TTL_SECONDS = 60;
const ALLOWED_PLATFORMS = new Set(["android", "ios"]);
const SAFE_RUNTIME_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MULTIPART_BOUNDARY = "expo-updates-boundary-7f3a9c2e";

function parseCacheTtl(raw: string | undefined): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 3600
    ? parsed
    : DEFAULT_CACHE_TTL_SECONDS;
}

function getDefaultCache(): CacheLike | undefined {
  const globalCaches = (globalThis as { readonly caches?: { readonly default?: CacheLike } })
    .caches;
  return globalCaches?.default;
}

function expoBaseHeaders(): Headers {
  return new Headers({
    "expo-protocol-version": "1",
    "expo-sfv-version": "0",
    "cache-control": "private, max-age=0",
  });
}

function noUpdateResponse(): Response {
  return new Response(null, { status: 204, headers: expoBaseHeaders() });
}

function isExpoEnvelope(value: unknown): value is ExpoEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind !== "manifest" && candidate.kind !== "rollback") return false;
  if (typeof candidate.signature !== "string" || candidate.signature.length === 0) return false;
  if (typeof candidate.body !== "string" || candidate.body.length === 0) return false;
  if (candidate.kind === "manifest" && typeof candidate.updateId !== "string") return false;
  return true;
}

function buildDirectiveMultipartBody(envelope: ExpoEnvelope, boundary: string): string {
  return [
    `--${boundary}`,
    'content-disposition: form-data; name="directive"',
    "content-type: application/json; charset=utf-8",
    `expo-signature: ${envelope.signature}`,
    "",
    envelope.body,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

async function fetchUpstreamCached(options: {
  readonly url: string;
  readonly ttlSeconds: number;
  readonly fetchImpl: typeof fetch;
  readonly cache?: CacheLike | undefined;
  readonly ctx?: WorkerExecutionContext | undefined;
}): Promise<Response> {
  const cacheKey = new Request(options.url, { method: "GET" });
  if (options.cache && options.ttlSeconds > 0) {
    const cached = await options.cache.match(cacheKey);
    if (cached) return cached;
  }

  const upstream = await options.fetchImpl(options.url, {
    headers: {
      accept: "application/json",
      "user-agent": "t3code-hot-update-worker",
    },
    redirect: "follow",
  });

  if (
    (upstream.status === 200 || upstream.status === 404) &&
    options.cache &&
    options.ttlSeconds > 0
  ) {
    const headers = new Headers(upstream.headers);
    headers.set("cache-control", `public, max-age=${options.ttlSeconds}`);
    const cacheable = new Response(upstream.clone().body, {
      status: upstream.status,
      headers,
    });
    const putPromise = options.cache.put(cacheKey, cacheable);
    if (options.ctx) options.ctx.waitUntil(putPromise);
    else await putPromise;
  }

  return upstream;
}

function sameUuid(a: string | null, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export async function handleRequest(
  request: Request,
  env: WorkerEnv = {},
  ctx?: WorkerExecutionContext,
  deps?: {
    readonly fetchImpl?: typeof fetch;
    readonly cache?: CacheLike | undefined;
  },
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  if (url.pathname === "/health") {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const repo = env.GITHUB_REPO?.trim() || DEFAULT_GITHUB_REPO;
  const liveTag = env.LIVE_TAG?.trim() || DEFAULT_LIVE_TAG;
  const ttlSeconds = parseCacheTtl(env.CACHE_TTL_SECONDS);
  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const cache = deps && "cache" in deps ? deps.cache : getDefaultCache();

  if (url.pathname === "/android/apk.json") {
    const upstreamUrl = `https://github.com/${repo}/releases/latest/download/android-update.json`;
    const upstream = await fetchUpstreamCached({
      url: upstreamUrl,
      ttlSeconds,
      fetchImpl,
      cache,
      ctx,
    });
    if (!upstream.ok) {
      return new Response("APK update manifest unavailable", {
        status: upstream.status === 404 ? 404 : 502,
        headers: { "cache-control": "no-store" },
      });
    }
    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${ttlSeconds}`,
      },
    });
  }

  if (url.pathname !== "/expo/manifest") {
    return new Response("Not Found", { status: 404 });
  }

  const platform = request.headers.get("expo-platform")?.trim().toLowerCase() ?? "";
  const runtimeVersion = request.headers.get("expo-runtime-version")?.trim() ?? "";
  if (!ALLOWED_PLATFORMS.has(platform)) {
    return new Response("Invalid or missing expo-platform header", { status: 400 });
  }
  if (!SAFE_RUNTIME_VERSION.test(runtimeVersion) || runtimeVersion.includes("..")) {
    return new Response("Invalid or missing expo-runtime-version header", { status: 400 });
  }

  const envelopeUrl = `https://github.com/${repo}/releases/download/${liveTag}/expo-${platform}-${runtimeVersion}.envelope.json`;
  const upstream = await fetchUpstreamCached({
    url: envelopeUrl,
    ttlSeconds,
    fetchImpl,
    cache,
    ctx,
  });

  if (upstream.status === 404) {
    return noUpdateResponse();
  }
  if (!upstream.ok) {
    return new Response("Upstream update store error", {
      status: 502,
      headers: { "cache-control": "no-store" },
    });
  }

  let parsed: unknown;
  try {
    parsed = await upstream.json();
  } catch {
    return new Response("Invalid upstream update envelope", { status: 502 });
  }
  if (!isExpoEnvelope(parsed)) {
    return new Response("Malformed upstream update envelope", { status: 502 });
  }

  const currentUpdateId = request.headers.get("expo-current-update-id");
  const embeddedUpdateId = request.headers.get("expo-embedded-update-id");

  if (parsed.kind === "manifest") {
    if (sameUuid(currentUpdateId, parsed.updateId)) {
      return noUpdateResponse();
    }
    const headers = expoBaseHeaders();
    headers.set("content-type", "application/json; charset=utf-8");
    headers.set("expo-signature", parsed.signature);
    return new Response(request.method === "HEAD" ? null : parsed.body, {
      status: 200,
      headers,
    });
  }

  if (currentUpdateId && embeddedUpdateId && sameUuid(currentUpdateId, embeddedUpdateId)) {
    return noUpdateResponse();
  }

  const boundary = parsed.body.includes(MULTIPART_BOUNDARY)
    ? `${MULTIPART_BOUNDARY}-${Date.now()}`
    : MULTIPART_BOUNDARY;
  const headers = expoBaseHeaders();
  headers.set("content-type", `multipart/mixed; boundary=${boundary}`);
  const multipartBody = buildDirectiveMultipartBody(parsed, boundary);
  return new Response(request.method === "HEAD" ? null : multipartBody, {
    status: 200,
    headers,
  });
}

export default {
  fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
