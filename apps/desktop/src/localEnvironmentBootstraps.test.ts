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
    for (const next of [
      [ready],
      [{ ...ready, httpBaseUrl: "http://localhost:2345", bootstrapToken: "rotated" }],
      [],
    ]) {
      now += 1_000;
      const before = read();
      expect(read()).toEqual(before);
      const calls = readAsync.mock.calls.length;
      response.resolve(next);
      await response.promise;
      expect(read()).toEqual(next);
      expect(readAsync).toHaveBeenCalledTimes(calls);
      response = Promise.withResolvers<unknown>();
    }
    expect(readSync).toHaveBeenCalledTimes(1);
    expect(readAsync).toHaveBeenCalledTimes(3);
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
