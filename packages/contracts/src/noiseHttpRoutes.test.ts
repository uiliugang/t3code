import { expect, it } from "vite-plus/test";
import { isNoiseHttpRoute } from "./noiseHttpRoutes.ts";

it.each([
  ["GET", "/api/connect/link-state", true],
  ["POST", "/api/connect/link-state", false],
  ["POST", "/api/connect/reachability", true],
  ["POST", "/api/connect/preferences", true],
  ["POST", "/api/connect/live-activity-preference", true],
  ["POST", "/api/connect/unlink", true],
  ["POST", "/api/connect/link-proof", false],
  ["POST", "/api/connect/relay-config", false],
  ["POST", "/api/connect/relays", false],
  ["POST", "/api/auth/connect-devices/approve", true],
  ["GET", "/api/auth/connect-devices/approve", false],
  ["POST", "/api/auth/websocket-ticket/media", false],
  ["POST", "/api/auth/browser-session", false],
  ["POST", "/oauth/token", false],
  ["GET", "/api/voice/models?benchmarks=1", true],
  ["POST", "/api/voice/cloud/openrouter/transcribe?model=author%2Fmodel", true],
  ["POST", "/api/voice/cloud/unknown/transcribe", false],
  ["GET", "/api/orchestration/threads/peer%20thread/transcript", true],
  ["GET", "/api/orchestration/threads/import%3Aclaude%2Forc%20lead/transcript", true],
  ["GET", "/api/orchestration/threads/a/extra/transcript", false],
  ["GET", "/api/assets/token.sig/favicon.png", true],
  ["GET", "/api/assets/token.sig/my%20shot.png", true],
  ["GET", `/api/assets/${"a".repeat(8_174)}/f.png`, true],
  ["GET", `/api/assets/${"a".repeat(8_175)}/f.png`, false],
  ["GET", "/api/assets/token.sig/favicon.png?range=1", false],
  ["GET", "/api/assets/token.sig/nested/index.html", false],
  ["GET", "/api/assets/token.sig/..", false],
  ["POST", "/api/assets/token.sig/favicon.png", false],
  ["GET", "/api/preview/tunnel", false],
] as const)("checks %s %s", (method, path, allowed) => {
  expect(isNoiseHttpRoute(method, new URL(path, "https://noise.invalid"))).toBe(allowed);
});
