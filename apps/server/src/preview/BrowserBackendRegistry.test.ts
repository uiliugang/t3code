import { describe, expect, it } from "@effect/vitest";
import type { BrowserBackendKind, PreviewAutomationOperation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { BrowserBackend } from "./BrowserBackend.ts";
import { BrowserBackendRegistry, layer } from "./BrowserBackendRegistry.ts";

const backend = (
  id: string,
  kind: BrowserBackendKind,
  options: { readonly available?: boolean; readonly profiles?: BrowserBackend["profiles"] } = {},
): BrowserBackend => ({
  descriptor: {
    id,
    kind,
    label: id,
    available: options.available ?? true,
    capabilities: {
      operations: [
        "status",
        "snapshot",
        "run",
        "handoff",
      ] as ReadonlyArray<PreviewAutomationOperation>,
      handoff: true,
      screenshots: true,
    },
  },
  profiles: options.profiles ?? [],
});

const program = <A, E>(effect: Effect.Effect<A, E, BrowserBackendRegistry | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(layer));

describe("BrowserBackendRegistry", () => {
  it.effect("ships the server's own engines", () =>
    program(
      Effect.gen(function* () {
        const descriptors = yield* (yield* BrowserBackendRegistry).descriptors;
        expect(descriptors.map((descriptor) => descriptor.id).toSorted()).toEqual([
          "desktop-webview",
          "headless-chromium",
        ]);
      }),
    ),
  );

  it.effect("adds an external backend only while its scope is open", () =>
    program(
      Effect.gen(function* () {
        const registry = yield* BrowserBackendRegistry;
        const external = backend("remote-chrome", "external-cdp");
        const before = yield* registry.descriptors;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* registry.register(external);
            expect((yield* registry.descriptors).map((item) => item.id)).toContain("remote-chrome");
            expect(yield* registry.profiles).toEqual([]);
          }),
        );
        expect(yield* registry.descriptors).toHaveLength(before.length);
      }),
    ),
  );

  it.effect("routes dev-server ports to a local engine", () =>
    program(
      Effect.gen(function* () {
        const registry = yield* BrowserBackendRegistry;
        const resolved = yield* registry.resolveBackend({ isEnvironmentPort: true });
        expect(resolved.descriptor.id).toBe("headless-chromium");
      }),
    ),
  );

  it.effect("routes a public URL to the explicit default backend", () =>
    program(
      Effect.gen(function* () {
        const registry = yield* BrowserBackendRegistry;
        yield* registry.register(backend("remote-chrome", "external-cdp"));
        const resolved = yield* registry.resolveBackend({
          isEnvironmentPort: false,
          defaultBackendId: "remote-chrome",
        });
        expect(resolved.descriptor.id).toBe("remote-chrome");
      }),
    ),
  );

  it.effect("errors instead of falling back when the explicit backend is offline", () =>
    program(
      Effect.gen(function* () {
        const registry = yield* BrowserBackendRegistry;
        yield* registry.register(backend("remote-chrome", "external-cdp", { available: false }));
        const error = yield* registry
          .resolveBackend({ isEnvironmentPort: false, defaultBackendId: "remote-chrome" })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ reason: "unavailable", backendId: "remote-chrome" });
      }),
    ),
  );

  it.effect("routes a profile prefixed with a backend id", () =>
    program(
      Effect.gen(function* () {
        const registry = yield* BrowserBackendRegistry;
        yield* registry.register(
          backend("remote-chrome", "external-cdp", {
            profiles: [{ id: "work", name: "Work" }],
          }),
        );
        const resolved = yield* registry.resolveBackend({
          isEnvironmentPort: false,
          profileId: "remote-chrome/work",
        });
        expect(resolved.descriptor.id).toBe("remote-chrome");
        expect(resolved.profiles).toEqual([{ id: "work", name: "Work" }]);
      }),
    ),
  );

  it.effect("names an unknown backend instead of guessing", () =>
    program(
      Effect.gen(function* () {
        const registry = yield* BrowserBackendRegistry;
        const error = yield* registry
          .resolveBackend({ isEnvironmentPort: false, profileId: "missing/profile" })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ reason: "not_found", backendId: "missing" });
      }),
    ),
  );

  it.effect("aggregates profiles of available backends", () =>
    program(
      Effect.gen(function* () {
        const registry = yield* BrowserBackendRegistry;
        yield* registry.register(
          backend("remote-chrome", "external-cdp", {
            profiles: [{ id: "work", name: "Work" }],
          }),
        );
        yield* registry.register(
          backend("offline", "external-cdp", {
            available: false,
            profiles: [{ id: "home", name: "Home" }],
          }),
        );
        expect(yield* registry.profiles).toEqual([{ id: "work", name: "Work" }]);
      }),
    ),
  );
});
