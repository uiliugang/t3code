import type { DesktopEnvironmentBootstrap } from "@t3tools/contracts";

export function createLocalEnvironmentBootstrapsReader(input: {
  readonly readSync: () => unknown;
  readonly readAsync: () => Promise<unknown>;
  readonly now: () => number;
}) {
  let snapshot: ReadonlyArray<DesktopEnvironmentBootstrap> | undefined;
  let refreshedAt = -Infinity;
  let refreshing = false;
  const finish = (result: unknown) => {
    if (Array.isArray(result)) snapshot = result;
    refreshedAt = input.now();
    refreshing = false;
  };

  return () => {
    if (snapshot === undefined) {
      const result = input.readSync();
      if (!Array.isArray(result)) return [];
      finish(result);
    } else if (!refreshing && input.now() - refreshedAt >= 1_000) {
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
