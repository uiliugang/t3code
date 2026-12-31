import type { DesktopBridge } from "@t3tools/contracts";

interface InFlightRequest {
  readonly kind: "read" | "refresh";
  readonly rejectedToken: string | null;
  stale: boolean;
  readonly promise: Promise<string | null>;
}

interface DesktopBearerTokenCache {
  readonly bridge: DesktopBridge;
  token: string | null;
  inFlight: InFlightRequest | null;
  unsubscribe: (() => void) | null;
}

let cache: DesktopBearerTokenCache | null = null;

function currentBridge(): DesktopBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

function cacheFor(bridge: DesktopBridge): DesktopBearerTokenCache {
  if (cache?.bridge === bridge) return cache;
  cache?.unsubscribe?.();
  const entry: DesktopBearerTokenCache = {
    bridge,
    token: null,
    inFlight: null,
    unsubscribe: null,
  };
  cache = entry;
  entry.unsubscribe =
    bridge.onLocalEnvironmentBearerTokenChanged?.(() => {
      if (cache !== entry) return;
      entry.token = null;
      if (entry.inFlight?.kind === "read") entry.inFlight.stale = true;
    }) ?? null;
  return entry;
}

function startRequest(
  entry: DesktopBearerTokenCache,
  kind: "read" | "refresh",
  rejectedToken: string | null,
  invoke: () => Promise<string>,
): Promise<string | null> {
  let request!: InFlightRequest;
  const promise = Promise.resolve()
    .then(invoke)
    .then((token) => {
      const next = typeof token === "string" && token.length > 0 ? token : null;
      if (cache === entry && !request.stale) {
        if (kind === "read") {
          if (next !== null) entry.token = next;
        } else if (next !== null && next !== rejectedToken) {
          entry.token = next;
        }
      }
      return next;
    })
    .finally(() => {
      if (entry.inFlight === request) entry.inFlight = null;
    });
  request = { kind, rejectedToken, stale: false, promise };
  entry.inFlight = request;
  return promise;
}

export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  const bridge = currentBridge();
  if (bridge === undefined) return Promise.resolve(null);
  const entry = cacheFor(bridge);
  if (entry.token !== null) return Promise.resolve(entry.token);
  if (entry.inFlight !== null && !entry.inFlight.stale) return entry.inFlight.promise;
  return startRequest(entry, "read", null, () => bridge.getLocalEnvironmentBearerToken());
}

export function refreshDesktopPrimaryBearerToken(rejectedToken: string): Promise<string | null> {
  const bridge = currentBridge();
  if (bridge === undefined) return Promise.resolve(null);
  const entry = cacheFor(bridge);
  if (entry.token !== null && entry.token !== rejectedToken) {
    return Promise.resolve(entry.token);
  }
  if (entry.inFlight?.kind === "refresh" && entry.inFlight.rejectedToken === rejectedToken) {
    return entry.inFlight.promise;
  }
  if (entry.token === rejectedToken) entry.token = null;
  if (entry.inFlight !== null) entry.inFlight.stale = true;
  return startRequest(entry, "refresh", rejectedToken, () =>
    bridge.getLocalEnvironmentBearerToken(rejectedToken),
  );
}

export function __resetDesktopPrimaryBearerTokenCacheForTests(): void {
  cache?.unsubscribe?.();
  cache = null;
}
