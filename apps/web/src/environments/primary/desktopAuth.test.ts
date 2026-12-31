import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";

import {
  __resetDesktopPrimaryBearerTokenCacheForTests,
  readDesktopPrimaryBearerToken,
  refreshDesktopPrimaryBearerToken,
} from "./desktopAuth";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createBridge(getToken: (rejectedToken?: string) => Promise<string>) {
  const listeners = new Set<() => void>();
  const unsubscribe = vi.fn((listener: () => void) => listeners.delete(listener));
  const getLocalEnvironmentBearerToken = vi.fn(getToken);
  const onLocalEnvironmentBearerTokenChanged = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => unsubscribe(listener);
  });
  const bridge = {
    getLocalEnvironmentBearerToken,
    onLocalEnvironmentBearerTokenChanged,
  } as unknown as DesktopBridge;
  return {
    bridge,
    getLocalEnvironmentBearerToken,
    onLocalEnvironmentBearerTokenChanged,
    unsubscribe,
    emitTokenChanged: () => {
      for (const listener of listeners) listener();
    },
  };
}

function installWindow(bridge: DesktopBridge) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { desktopBridge: bridge },
  });
}

describe("desktop primary bearer token cache", { concurrent: false }, () => {
  afterEach(() => {
    __resetDesktopPrimaryBearerTokenCacheForTests();
    Reflect.deleteProperty(globalThis, "window");
    vi.unstubAllGlobals();
  });

  it("caches the token and shares one in-flight IPC call", async () => {
    const pending = deferred<string>();
    let calls = 0;
    const { bridge } = createBridge(() => {
      calls += 1;
      return pending.promise;
    });
    installWindow(bridge);

    const first = readDesktopPrimaryBearerToken();
    const second = readDesktopPrimaryBearerToken();
    await Promise.resolve();
    expect(calls).toBe(1);

    pending.resolve("token-1");
    await expect(Promise.all([first, second])).resolves.toEqual(["token-1", "token-1"]);
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-1");
    expect(calls).toBe(1);
  });

  it("does not cache a failed read", async () => {
    const { bridge, getLocalEnvironmentBearerToken } = createBridge(() =>
      Promise.reject(new Error("backend offline")),
    );
    installWindow(bridge);

    await expect(readDesktopPrimaryBearerToken()).rejects.toThrow("backend offline");
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(1);

    getLocalEnvironmentBearerToken.mockResolvedValueOnce("token-2");
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-2");
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-2");
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(2);
  });

  it("returns a cached newer token from refresh without another IPC call", async () => {
    const { bridge, getLocalEnvironmentBearerToken } = createBridge(async () => "token-1");
    installWindow(bridge);

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-1");
    await expect(refreshDesktopPrimaryBearerToken("token-0")).resolves.toBe("token-1");
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(1);
  });

  it("replaces the cached token when it is rejected", async () => {
    const { bridge, getLocalEnvironmentBearerToken } = createBridge(async (rejectedToken) =>
      rejectedToken === undefined ? "token-1" : "token-2",
    );
    installWindow(bridge);

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-1");
    await expect(refreshDesktopPrimaryBearerToken("token-1")).resolves.toBe("token-2");
    expect(getLocalEnvironmentBearerToken.mock.calls).toEqual([[], ["token-1"]]);
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-2");
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(2);
  });

  it("shares an in-flight refresh for the same rejected token", async () => {
    const pending = deferred<string>();
    const { bridge, getLocalEnvironmentBearerToken } = createBridge((rejectedToken) =>
      rejectedToken === undefined ? Promise.resolve("token-1") : pending.promise,
    );
    installWindow(bridge);

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-1");
    const first = refreshDesktopPrimaryBearerToken("token-1");
    const second = refreshDesktopPrimaryBearerToken("token-1");
    await Promise.resolve();
    expect(getLocalEnvironmentBearerToken.mock.calls).toEqual([[], ["token-1"]]);

    pending.resolve("token-2");
    await expect(Promise.all([first, second])).resolves.toEqual(["token-2", "token-2"]);
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-2");
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(2);
  });

  it("clears the cache when the main process announces a token change", async () => {
    let currentToken = "token-1";
    const { bridge, getLocalEnvironmentBearerToken, emitTokenChanged } = createBridge(async () => {
      return currentToken;
    });
    installWindow(bridge);

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-1");
    currentToken = "token-2";
    emitTokenChanged();
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-2");
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(2);
  });

  it("marks an in-flight read stale and starts a fresh read after a token change", async () => {
    const firstRead = deferred<string>();
    const secondRead = deferred<string>();
    let calls = 0;
    const { bridge, emitTokenChanged } = createBridge(() => {
      calls += 1;
      return calls === 1 ? firstRead.promise : secondRead.promise;
    });
    installWindow(bridge);

    const staleRead = readDesktopPrimaryBearerToken();
    await Promise.resolve();
    emitTokenChanged();
    const freshRead = readDesktopPrimaryBearerToken();
    await Promise.resolve();
    expect(calls).toBe(2);

    firstRead.resolve("token-old");
    await expect(staleRead).resolves.toBe("token-old");
    secondRead.resolve("token-new");
    await expect(freshRead).resolves.toBe("token-new");

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-new");
    expect(calls).toBe(2);
  });

  it("keeps an in-flight refresh valid across a token change announcement", async () => {
    const refresh = deferred<string>();
    const { bridge, getLocalEnvironmentBearerToken, emitTokenChanged } = createBridge((rejected) =>
      rejected === undefined ? Promise.resolve("token-1") : refresh.promise,
    );
    installWindow(bridge);

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-1");
    const refreshing = refreshDesktopPrimaryBearerToken("token-1");
    await Promise.resolve();
    emitTokenChanged();
    refresh.resolve("token-2");
    await expect(refreshing).resolves.toBe("token-2");

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-2");
    expect(getLocalEnvironmentBearerToken).toHaveBeenCalledTimes(2);
  });

  it("drops an in-flight read that was superseded by a refresh", async () => {
    const staleRead = deferred<string>();
    let calls = 0;
    const { bridge } = createBridge((rejected) => {
      calls += 1;
      return rejected === undefined ? staleRead.promise : Promise.resolve("token-2");
    });
    installWindow(bridge);

    const reading = readDesktopPrimaryBearerToken();
    await Promise.resolve();
    const refreshing = refreshDesktopPrimaryBearerToken("token-1");
    await expect(refreshing).resolves.toBe("token-2");
    staleRead.resolve("token-1");
    await expect(reading).resolves.toBe("token-1");

    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-2");
    expect(calls).toBe(2);
  });

  it("resets the cache and rebinds listeners when the bridge instance changes", async () => {
    const first = createBridge(async () => "token-1");
    installWindow(first.bridge);
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-1");
    expect(first.onLocalEnvironmentBearerTokenChanged).toHaveBeenCalledTimes(1);

    const second = createBridge(async () => "token-2");
    installWindow(second.bridge);
    await expect(readDesktopPrimaryBearerToken()).resolves.toBe("token-2");
    expect(second.onLocalEnvironmentBearerTokenChanged).toHaveBeenCalledTimes(1);
    expect(first.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
