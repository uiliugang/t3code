import { NOISE_HTTP_MAX_PATH_LENGTH } from "./noiseHttp.ts";

const readPaths = new Set([
  "/api/bot/diagnostics",
  "/api/connect/link-state",
  "/api/voice/cloud/keys",
  "/api/voice/cloud/openrouter/models",
  "/api/voice/status",
  "/api/voice/models",
]);

const writePaths = new Set([
  "/api/connect/reachability",
  "/api/connect/preferences",
  "/api/connect/live-activity-preference",
  "/api/connect/unlink",
  "/api/pull-requests/diff",
  "/api/auth/pairing-token",
  "/api/auth/pairing-links/revoke",
  "/api/auth/clients/revoke",
  "/api/auth/clients/revoke-others",
  "/api/auth/connect-devices/approve",
  "/api/auth/connect-devices/revoke",
  "/api/voice/models/prepare",
  "/api/voice/models/download",
  "/api/voice/models/select",
  "/api/voice/models/cancel",
  "/api/voice/models/remove",
  "/api/voice/models/link",
  "/api/voice/acceleration",
  "/api/voice/model-unload-timeout",
  "/api/voice/transcribe",
  "/api/voice/post-process",
]);

const SIGNED_ASSET_NOISE_PATH_PATTERN =
  /^\/api\/assets\/(?!\.{1,2}\/)[\w.-]+\/(?!(?:\.|%2[eE]){1,2}$)[^/\\?#\s]+$/u;

export function isSignedAssetNoisePath(path: string): boolean {
  return path.length <= NOISE_HTTP_MAX_PATH_LENGTH && SIGNED_ASSET_NOISE_PATH_PATTERN.test(path);
}

/** Only finite environment API calls can reuse the principal authenticated by Noise. */
export function isNoiseHttpRoute(method: string, url: URL): boolean {
  const path = url.pathname;
  if (method === "GET") {
    return (
      readPaths.has(path) ||
      /^\/api\/orchestration\/threads\/[^/]+\/transcript$/.test(path) ||
      (url.search === "" && isSignedAssetNoisePath(path))
    );
  }
  return (
    method === "POST" &&
    (writePaths.has(path) ||
      /^\/api\/voice\/cloud\/(openai|xai|openrouter)\/(key|transcribe)$/.test(path))
  );
}
