import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import {
  createProjectFaviconCache,
  createProjectFaviconImageLoader,
  PROJECT_FAVICON_CACHE_MAX_BYTES,
  PROJECT_FAVICON_CACHE_MAX_ENTRIES,
  PROJECT_FAVICON_MAX_DATA_URL_LENGTH,
  type ProjectFaviconEntry,
  type ProjectFaviconStorage,
} from "./projectFaviconCache.ts";

const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
const url = "https://remote.test/api/assets/token-a/vabc-icon.svg";
const image = "data:image/png;base64,aWNvbg==";
const replacement = "data:image/png;base64,bmV3";
const signal = () => new AbortController().signal;

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const records = new Map<string, ProjectFaviconEntry>();
  const load = vi.fn(async () => image);
  const storage: ProjectFaviconStorage = {
    list: async () => [...records.values()],
    put: async (key, entry) => {
      records.set(key, entry);
    },
    remove: async (key) => {
      records.delete(key);
    },
  };
  return {
    storage,
    load,
    records,
    cache: createProjectFaviconCache({ storage, load }),
  };
}

describe("persistent project favicon cache", () => {
  it("isolates projects sharing a workspace after rehydration", async () => {
    const { cache, load, storage } = fixture();
    const first = { ...target, projectId: ProjectId.make("first") };
    const second = { ...target, projectId: ProjectId.make("second") };
    await cache.resolve(first, url, signal());
    expect(cache.peek(second)).toBeNull();
    load.mockResolvedValueOnce(replacement);
    await cache.resolve(second, url, signal());
    await cache.flush();
    const restored = createProjectFaviconCache({ storage, load });
    await restored.hydrate();
    expect(restored.peek(first)).toBe(image);
    expect(restored.peek(second)).toBe(replacement);
    expect(restored.peek(target)).toBeNull();
  });

  it("isolates environments, workspaces, and icon selections", async () => {
    const { cache } = fixture();
    await cache.resolve(target, url, signal());
    expect(cache.peek({ ...target, faviconPath: null })).toBe(image);
    expect(cache.peek({ ...target, faviconPath: "brand.svg" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/other" })).toBeNull();
    expect(cache.peek({ ...target, environmentId: EnvironmentId.make("other") })).toBeNull();
  });

  it.each([
    {
      scope: "one environment",
      waitForDownload: false,
      clear: (cache: ReturnType<typeof fixture>["cache"]) =>
        cache.clearEnvironment(target.environmentId),
      remaining: 1,
    },
    {
      scope: "every environment",
      waitForDownload: false,
      clear: (cache: ReturnType<typeof fixture>["cache"]) => cache.clearAll(),
      remaining: 0,
    },
    {
      scope: "one environment",
      waitForDownload: true,
      clear: (cache: ReturnType<typeof fixture>["cache"]) =>
        cache.clearEnvironment(target.environmentId),
      remaining: 1,
    },
    {
      scope: "every environment",
      waitForDownload: true,
      clear: (cache: ReturnType<typeof fixture>["cache"]) => cache.clearAll(),
      remaining: 0,
    },
  ])(
    "does not restore images for $scope removed during a download (started: $waitForDownload)",
    async ({ clear, remaining, waitForDownload }) => {
      const { cache, load, records } = fixture();
      const other = { ...target, environmentId: EnvironmentId.make("other") };
      await cache.resolve(other, url, signal());
      const next = deferred<string>();
      const started = deferred<void>();
      load.mockImplementationOnce(() => {
        started.resolve();
        return next.promise;
      });
      const pending = cache.resolve(target, url, signal());
      if (waitForDownload) await started.promise;
      await clear(cache);
      next.resolve(image);
      await pending;
      await cache.flush();
      expect(cache.peek(target)).toBeNull();
      expect(records.size).toBe(remaining);
    },
  );

  it("bounds individual images, total bytes, and entry count in storage", async () => {
    const { cache, load, records } = fixture();
    load.mockResolvedValueOnce(
      `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    expect(await cache.resolve(target, url, signal())).toBe(url);
    expect(cache.peek(target)).toBeNull();
    const large = `data:image/png;base64,${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH - 32)}`;
    load.mockResolvedValue(large);
    for (let i = 0; i < 40; i++) {
      await cache.resolve({ ...target, cwd: `/large-${i}` }, url, signal());
    }
    await cache.flush();
    expect(
      [...records.values()].reduce((total, entry) => total + entry.dataUrl.length, 0),
    ).toBeLessThanOrEqual(PROJECT_FAVICON_CACHE_MAX_BYTES);
    expect(cache.peek({ ...target, cwd: "/large-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/large-39" })).toBe(large);
    load.mockResolvedValue(image);
    for (let i = 0; i <= PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      await cache.resolve({ ...target, cwd: `/small-${i}` }, url, signal());
    }
    await cache.flush();
    expect(records.size).toBe(PROJECT_FAVICON_CACHE_MAX_ENTRIES);
    expect(cache.peek({ ...target, cwd: "/small-0" })).toBeNull();
  });

  it("loads saved icons once storage recovers from a failed read, keeping newer ones", async () => {
    const { storage, records } = fixture();
    const saved = (cwd: string) => ({
      ...target,
      cwd,
      faviconPath: null,
      revision: "old",
      dataUrl: image,
    });
    records.set("target", saved(target.cwd));
    for (let i = 0; i < PROJECT_FAVICON_CACHE_MAX_ENTRIES; i++) {
      records.set(`old-${i}`, saved(`/old-${i}`));
    }
    const blocked = new Error("Project icon cache is blocked.");
    const fresh = "data:image/png;base64,bmV3";
    const cache = createProjectFaviconCache({
      storage: {
        ...storage,
        list: vi.fn(storage.list).mockRejectedValueOnce(blocked),
        put: vi.fn(storage.put).mockRejectedValueOnce(blocked),
      },
      load: async () => fresh,
    });
    expect(await cache.resolve(target, url, signal())).toBe(fresh);
    await cache.hydrate();
    expect(cache.peek(target)).toBe(fresh);
    expect(cache.peek({ ...target, cwd: "/old-0" })).toBeNull();
    expect(cache.peek({ ...target, cwd: "/old-1" })).toBe(image);
  });

  it("evicts a stale cached icon when the replacement exceeds cache limits while keeping it on transient failures", async () => {
    const svgHeaders = { "content-type": "image/svg+xml" };
    const fetch = vi.fn(async () => new Response("<svg/>", { headers: svgHeaders }));
    const { storage, records } = fixture();
    const load = createProjectFaviconImageLoader({ fetch, downscale: async () => image });
    const cache = createProjectFaviconCache({ storage, load });
    const urlV2 = url.replace("vabc", "v2");
    const urlV3 = url.replace("vabc-icon.svg", "v3-icon.png");
    const v1DataUrl = await cache.resolve(target, url, signal());
    await cache.flush();
    expect(cache.peek(target)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(records.size).toBe(1);
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect(await cache.resolve(target, urlV2, signal())).toBe(v1DataUrl);
    expect(cache.peek(target)).toBe(v1DataUrl);
    expect(records.size).toBe(1);
    fetch.mockResolvedValueOnce(
      new Response(new Uint8Array(PROJECT_FAVICON_MAX_DATA_URL_LENGTH), { headers: svgHeaders }),
    );
    expect(await cache.resolve(target, urlV2, signal())).toBe(urlV2);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
    expect(await cache.resolve(target, url, signal())).toBe(v1DataUrl);
    const largePng = { "content-type": "image/png", "content-length": String(4 * 1024 * 1024 + 1) };
    fetch.mockResolvedValueOnce(new Response(null, { headers: largePng }));
    expect(await cache.resolve(target, urlV3, signal())).toBe(urlV3);
    await cache.flush();
    expect(cache.peek(target)).toBeNull();
    expect(records.size).toBe(0);
  });
});
