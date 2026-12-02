import type { DesktopEnvironmentBootstrap } from "@t3tools/contracts";

const PENDING_REFRESH_INTERVAL_MS = 1_000;
const READY_REFRESH_INTERVAL_MS = 15_000;

export function createLocalEnvironmentBootstrapsReader(input: {
  readonly readSync: () => unknown;
  readonly readAsync: () => Promise<unknown>;
  readonly now: () => number;
}) {
  let snapshot: ReadonlyArray<DesktopEnvironmentBootstrap> | undefined;
  let refreshedAt = -Infinity;
  let refreshing = false;
  let lastRefreshFailed = false;
  const finish = (result: unknown) => {
    if (Array.isArray(result)) {
      snapshot = result;
      lastRefreshFailed = false;
    } else {
      lastRefreshFailed = true;
    }
    refreshedAt = input.now();
    refreshing = false;
  };
  // The URLs appear while the backend is still booting, but the renderer cannot connect until the
  // ready state supplies a bootstrap token. Waiting for the token avoids caching a tokenless
  // snapshot for the ready cadence and stalling startup authentication behind it.
  const refreshInterval = () =>
    !lastRefreshFailed &&
    snapshot !== undefined &&
    snapshot.length > 0 &&
    snapshot.every(
      (entry) =>
        entry.httpBaseUrl !== null &&
        entry.wsBaseUrl !== null &&
        typeof entry.bootstrapToken === "string" &&
        entry.bootstrapToken.length > 0,
    )
      ? READY_REFRESH_INTERVAL_MS
      : PENDING_REFRESH_INTERVAL_MS;

  return () => {
    if (snapshot === undefined) {
      const result = input.readSync();
      if (!Array.isArray(result)) return [];
      finish(result);
    } else if (!refreshing && input.now() - refreshedAt >= refreshInterval()) {
      refreshing = true;
      // Reconciliation keeps reading synchronously; only the first read blocks the renderer.
      try {
        void input.readAsync().then(finish, () => finish(undefined));
      } catch {
        finish(undefined);
      }
    }
    return snapshot!;
  };
}
