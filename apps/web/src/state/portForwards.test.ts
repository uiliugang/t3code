import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createLocalityResultAtom } from "./portForwards";

const REMOTE = EnvironmentId.make("remote-env");

describe("createLocalityResultAtom", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("bypasses desktop failure backoff on the first probe of each connection only", async () => {
    vi.useFakeTimers();
    const sessionAtom = Atom.make<AsyncResult.AsyncResult<Option.Option<object>, unknown>>(
      AsyncResult.success(Option.some({ id: 1 })),
    );
    const calls: Array<{
      readonly environmentId: EnvironmentId;
      readonly options: { readonly bypassFailureCache?: boolean } | undefined;
    }> = [];
    let attempt = 0;
    const sharesLoopback = vi.fn(
      (
        environmentId: EnvironmentId,
        options?: { readonly bypassFailureCache?: boolean },
      ): Promise<boolean> => {
        calls.push({ environmentId, options });
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(new Error("transient reconnect race"));
        }
        return Promise.resolve(false);
      },
    );

    const localityAtom = createLocalityResultAtom({
      transportSessionAtom: () => sessionAtom,
      getPreviewBridge: () => ({ sharesLoopback }),
    });
    const registry = AtomRegistry.make();
    const cancel = registry.mount(localityAtom(REMOTE));

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([{ environmentId: REMOTE, options: { bypassFailureCache: true } }]);

      // Retry after 1s exponential delay does not bypass failure cache.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([
        { environmentId: REMOTE, options: { bypassFailureCache: true } },
        { environmentId: REMOTE, options: undefined },
      ]);
      expect(AsyncResult.getOrElse(registry.get(localityAtom(REMOTE)), () => undefined)).toBe(
        "remote",
      );

      // A new transport session probes anew and bypasses failure backoff once again.
      registry.set(sessionAtom, AsyncResult.success(Option.some({ id: 2 })));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual([
        { environmentId: REMOTE, options: { bypassFailureCache: true } },
        { environmentId: REMOTE, options: undefined },
        { environmentId: REMOTE, options: { bypassFailureCache: true } },
      ]);
    } finally {
      cancel();
      registry.dispose();
    }
  });
});
