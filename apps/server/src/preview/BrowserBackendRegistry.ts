import type { PreviewAutomationProfile } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import {
  BrowserBackendError,
  BUILTIN_BACKEND_ID,
  BUILTIN_DESKTOP_BACKEND_ID,
  builtinBrowserBackends,
  type BrowserBackend,
  type BrowserBackendDescriptor,
} from "./BrowserBackend.ts";

export interface ResolveBrowserBackendInput {
  /** `"<backendId>/<profileId>"` pins a backend; otherwise the plain profile id. */
  readonly profileId?: string | undefined;
  /** Dev-server ports are served by the local engines first. */
  readonly isEnvironmentPort: boolean;
  readonly defaultBackendId?: string | undefined;
}

const backendKey = (descriptor: BrowserBackendDescriptor) => descriptor.id;

/**
 * Owns every browser engine the server can drive. Built-ins register at layer construction;
 * external backends register within a scope so a dropped connection unregisters itself.
 */
export class BrowserBackendRegistry extends Context.Service<
  BrowserBackendRegistry,
  {
    readonly register: (backend: BrowserBackend) => Effect.Effect<void, never, Scope.Scope>;
    readonly descriptors: Effect.Effect<ReadonlyArray<BrowserBackendDescriptor>>;
    readonly profiles: Effect.Effect<ReadonlyArray<PreviewAutomationProfile>>;
    readonly resolveBackend: (
      input: ResolveBrowserBackendInput,
    ) => Effect.Effect<BrowserBackend, BrowserBackendError>;
  }
>()("t3/preview/BrowserBackendRegistry") {}

const make = Effect.gen(function* () {
  const backends = yield* SynchronizedRef.make<ReadonlyMap<string, BrowserBackend>>(
    new Map(builtinBrowserBackends().map((backend) => [backendKey(backend.descriptor), backend])),
  );

  const add = (backend: BrowserBackend) =>
    SynchronizedRef.update(backends, (current) => {
      const next = new Map(current);
      next.set(backendKey(backend.descriptor), backend);
      return next;
    });

  const drop = (backend: BrowserBackend) =>
    SynchronizedRef.update(backends, (current) => {
      const next = new Map(current);
      // A built-in belongs to the server itself; an external backend reusing its id must not remove it.
      if (next.get(backendKey(backend.descriptor)) !== backend) return current;
      next.delete(backendKey(backend.descriptor));
      return next;
    });

  const register: BrowserBackendRegistry["Service"]["register"] = (backend) =>
    Effect.acquireRelease(add(backend), () => drop(backend));

  const descriptors = SynchronizedRef.get(backends).pipe(
    Effect.map((current) => Array.from(current.values(), (backend) => backend.descriptor)),
  );

  const profiles = SynchronizedRef.get(backends).pipe(
    Effect.map((current) =>
      [...current.values()]
        .filter((backend) => backend.descriptor.available)
        .flatMap((backend) => backend.profiles),
    ),
  );

  const resolveBackend: BrowserBackendRegistry["Service"]["resolveBackend"] = Effect.fn(
    "BrowserBackendRegistry.resolveBackend",
  )(function* (input) {
    const current = [...(yield* SynchronizedRef.get(backends)).values()];
    const find = (id: string) => current.find((backend) => backend.descriptor.id === id);
    const check = (backend: BrowserBackend) =>
      backend.descriptor.available
        ? Effect.succeed(backend)
        : Effect.fail(
            new BrowserBackendError({ backendId: backend.descriptor.id, reason: "unavailable" }),
          );

    const prefixSeparator = input.profileId?.indexOf("/") ?? -1;
    if (input.profileId !== undefined && prefixSeparator > 0) {
      const backendId = input.profileId.slice(0, prefixSeparator);
      const backend = find(backendId);
      if (!backend) return yield* new BrowserBackendError({ backendId, reason: "not_found" });
      return yield* check(backend);
    }

    const builtinForPorts = () => {
      const preferred =
        input.defaultBackendId === undefined ? undefined : find(input.defaultBackendId);
      if (
        preferred &&
        (preferred.descriptor.id === BUILTIN_BACKEND_ID ||
          preferred.descriptor.id === BUILTIN_DESKTOP_BACKEND_ID)
      ) {
        return preferred;
      }
      return find(BUILTIN_BACKEND_ID) ?? find(BUILTIN_DESKTOP_BACKEND_ID);
    };

    const builtin = builtinForPorts();
    if (input.isEnvironmentPort && builtin !== undefined) return yield* check(builtin);

    if (input.defaultBackendId !== undefined) {
      const explicit = find(input.defaultBackendId);
      if (!explicit)
        return yield* new BrowserBackendError({
          backendId: input.defaultBackendId,
          reason: "not_found",
        });
      return yield* check(explicit);
    }

    const fallback =
      find(BUILTIN_BACKEND_ID) ??
      find(BUILTIN_DESKTOP_BACKEND_ID) ??
      current.find((backend) => backend.descriptor.available);
    if (!fallback) return yield* new BrowserBackendError({ reason: "no_default" });
    return yield* check(fallback);
  });

  return BrowserBackendRegistry.of({ register, descriptors, profiles, resolveBackend });
}).pipe(Effect.withSpan("BrowserBackendRegistry.make"));

export const layer = Layer.effect(BrowserBackendRegistry, make);
