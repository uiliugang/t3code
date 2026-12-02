import { describe, expect, it, vi } from "vite-plus/test";
import type { DesktopEnvironmentBootstrap } from "@t3tools/contracts";

import { createLocalEnvironmentBootstrapsReader } from "./localEnvironmentBootstraps.ts";

const pending: DesktopEnvironmentBootstrap = {
  id: "primary",
  label: "Local",
  httpBaseUrl: null,
  wsBaseUrl: null,
};

describe("local environment bootstrap cache", () => {
  it("reads synchronously once, refreshes single-flight and observes readiness, rotation and removal", async () => {
    let now = 0;
    let response = Promise.withResolvers<unknown>();
    const readSync = vi.fn(() => [pending]);
    const readAsync = vi.fn(() => response.promise);
    const read = createLocalEnvironmentBootstrapsReader({ readSync, readAsync, now: () => now });
    expect(read()).toEqual([pending]);
    expect(read()).toEqual([pending]);
    expect(readSync).toHaveBeenCalledTimes(1);
    expect(readAsync).not.toHaveBeenCalled();

    const ready = {
      ...pending,
      httpBaseUrl: "http://localhost:1234",
      wsBaseUrl: "ws://localhost:1234",
      bootstrapToken: "first",
    };
    const rotated = { ...ready, httpBaseUrl: "http://localhost:2345", bootstrapToken: "rotated" };

    // While pending, reconcile every second; a refresh in flight is not started twice.
    now += 1_000;
    expect(read()).toEqual([pending]);
    expect(readAsync).toHaveBeenCalledTimes(1);
    expect(read()).toEqual([pending]);
    expect(readAsync).toHaveBeenCalledTimes(1);
    response.resolve([ready]);
    await response.promise;
    expect(read()).toEqual([ready]);

    // Once ready, reconcile every fifteen seconds.
    response = Promise.withResolvers<unknown>();
    now += 14_999;
    expect(read()).toEqual([ready]);
    expect(readAsync).toHaveBeenCalledTimes(1);
    now += 1;
    expect(read()).toEqual([ready]);
    expect(readAsync).toHaveBeenCalledTimes(2);
    response.resolve([rotated]);
    await response.promise;
    expect(read()).toEqual([rotated]);

    // An empty snapshot returns to the pending cadence.
    response = Promise.withResolvers<unknown>();
    now += 15_000;
    expect(read()).toEqual([rotated]);
    expect(readAsync).toHaveBeenCalledTimes(3);
    response.resolve([]);
    await response.promise;
    expect(read()).toEqual([]);

    response = Promise.withResolvers<unknown>();
    now += 1_000;
    expect(read()).toEqual([]);
    expect(readAsync).toHaveBeenCalledTimes(4);
    expect(readSync).toHaveBeenCalledTimes(1);
  });

  it("refreshes ready snapshots every 15s and pending snapshots every 1s", async () => {
    const ready = {
      ...pending,
      httpBaseUrl: "http://localhost:1234",
      wsBaseUrl: "ws://localhost:1234",
      bootstrapToken: "token",
    };
    let now = 0;
    const response = Promise.withResolvers<unknown>();
    const readAsync = vi.fn(() => response.promise);
    const read = createLocalEnvironmentBootstrapsReader({
      readSync: () => [ready],
      readAsync,
      now: () => now,
    });
    expect(read()).toEqual([ready]);
    now += 14_999;
    expect(read()).toEqual([ready]);
    expect(readAsync).not.toHaveBeenCalled();
    now += 1;
    expect(read()).toEqual([ready]);
    expect(readAsync).toHaveBeenCalledTimes(1);
    response.resolve([ready]);
    await response.promise;

    let pendingNow = 0;
    const pendingAsync = vi.fn(async () => [pending]);
    const readPending = createLocalEnvironmentBootstrapsReader({
      readSync: () => [pending],
      readAsync: pendingAsync,
      now: () => pendingNow,
    });
    expect(readPending()).toEqual([pending]);
    pendingNow += 999;
    expect(readPending()).toEqual([pending]);
    expect(pendingAsync).not.toHaveBeenCalled();
    pendingNow += 1;
    expect(readPending()).toEqual([pending]);
    expect(pendingAsync).toHaveBeenCalledTimes(1);
  });

  it("keeps the pending cadence until a ready snapshot carries a bootstrap token", async () => {
    const urlsWithoutToken = {
      ...pending,
      httpBaseUrl: "http://localhost:1234",
      wsBaseUrl: "ws://localhost:1234",
    };
    let now = 0;
    const response = Promise.withResolvers<unknown>();
    const readAsync = vi.fn(() => response.promise);
    const read = createLocalEnvironmentBootstrapsReader({
      readSync: () => [urlsWithoutToken],
      readAsync,
      now: () => now,
    });
    expect(read()).toEqual([urlsWithoutToken]);
    now += 1_000;
    expect(read()).toEqual([urlsWithoutToken]);
    expect(readAsync).toHaveBeenCalledTimes(1);

    // The backend is up, but the renderer cannot authenticate without the token, so keep polling.
    const ready = { ...urlsWithoutToken, bootstrapToken: "token" };
    response.resolve([ready]);
    await response.promise;
    now += 14_999;
    expect(read()).toEqual([ready]);
    expect(readAsync).toHaveBeenCalledTimes(1);
  });

  it("retains the snapshot on failed or invalid refresh and retries after the freshness window", async () => {
    let now = 0;
    const readAsync = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("IPC unavailable"))
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => {
        throw new Error("IPC destroyed");
      })
      .mockResolvedValueOnce([]);
    const read = createLocalEnvironmentBootstrapsReader({
      readSync: () => [pending],
      readAsync,
      now: () => now,
    });
    expect(read()).toEqual([pending]);
    for (let attempt = 0; attempt < 4; attempt++) {
      now += 1_000;
      expect(read()).toEqual([pending]);
      const result = readAsync.mock.results[attempt]!;
      if (result.type === "return") await result.value.catch(() => undefined);
      expect(read()).toEqual(attempt === 3 ? [] : [pending]);
      expect(readAsync).toHaveBeenCalledTimes(attempt + 1);
    }
  });

  it("does not cache a failed initial synchronous read", () => {
    const readSync = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("IPC unavailable");
      })
      .mockReturnValueOnce(undefined)
      .mockReturnValue([pending]);
    const read = createLocalEnvironmentBootstrapsReader({
      readSync,
      readAsync: async () => [],
      now: () => 0,
    });
    expect(read).toThrow("IPC unavailable");
    expect(read()).toEqual([]);
    expect(read()).toEqual([pending]);
  });
});
