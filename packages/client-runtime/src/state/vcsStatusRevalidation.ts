// @effect-diagnostics globalTimers:off globalDate:off - The wake debounce and cooldown run outside an Effect runtime.
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./runtime.ts";

export interface VcsStatusRevalidationTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

interface CoordinatorTarget {
  readonly target: VcsStatusRevalidationTarget;
}

interface CoordinatorState {
  readonly activeTargets: Map<string, CoordinatorTarget>;
  readonly inFlight: Set<string>;
  readonly lastRefreshedAt: Map<string, number>;
  unsubscribeWake: (() => void) | undefined;
  wakeTimer: ReturnType<typeof setTimeout> | undefined;
}

const keyOf = (target: VcsStatusRevalidationTarget) =>
  JSON.stringify([target.environmentId, target.cwd]);

/** One atom per checkout. All checkouts in a registry share one wake listener,
 * debounce timer, in-flight dedupe set, and optional cooldown, so many sidebar
 * rows cannot flood the server with refresh RPCs. */
export function createVcsStatusRevalidationAtomFamily<
  R,
  TInput extends { readonly cwd: string } = { readonly cwd: string },
>(input: {
  readonly refreshStatus: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: TInput },
    R,
    unknown
  >;
  readonly makeInput?: (cwd: string) => TInput;
  readonly connected?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly subscribeWake?: (wake: () => void) => () => void;
  readonly wakeDebounceMs?: number;
  readonly wakeCooldownMs?: number;
  readonly wakeMaxConcurrency?: number;
  readonly onRefreshed?: (result: AtomCommandResult<R, unknown>) => void;
}) {
  const wakeDebounceMs = input.wakeDebounceMs ?? 0;
  const wakeCooldownMs = input.wakeCooldownMs ?? 0;
  const wakeMaxConcurrency = input.wakeMaxConcurrency ?? Number.POSITIVE_INFINITY;

  const coordinators = new WeakMap<AtomRegistry.AtomRegistry, CoordinatorState>();
  const targets = new Map<string, VcsStatusRevalidationTarget>();

  const coordinatorFor = (registry: AtomRegistry.AtomRegistry): CoordinatorState => {
    let state = coordinators.get(registry);
    if (state === undefined) {
      state = {
        activeTargets: new Map(),
        inFlight: new Set(),
        lastRefreshedAt: new Map(),
        unsubscribeWake: undefined,
        wakeTimer: undefined,
      };
      coordinators.set(registry, state);
    }
    return state;
  };

  const refreshTarget = async (
    state: CoordinatorState,
    registry: AtomRegistry.AtomRegistry,
    key: string,
    options: { readonly force?: boolean } = {},
  ): Promise<void> => {
    const alreadyInFlight = state.inFlight.has(key);
    if (alreadyInFlight && options.force !== true) return;
    const entry = state.activeTargets.get(key);
    if (entry === undefined) return;
    // A forced reconnect may overlap an in-flight wake refresh; only the run that
    // owns the slot clears it, so a forced run never drops another's dedupe.
    const ownsSlot = !alreadyInFlight;
    if (ownsSlot) state.inFlight.add(key);
    state.lastRefreshedAt.set(key, Date.now());
    try {
      const { environmentId, cwd } = entry.target;
      const refreshInput = (input.makeInput?.(cwd) ?? { cwd }) as TInput;
      const result = await runAtomCommand(
        registry,
        input.refreshStatus,
        { environmentId, input: refreshInput },
        { reportFailure: false },
      );
      input.onRefreshed?.(result);
    } finally {
      if (ownsSlot) state.inFlight.delete(key);
      state.lastRefreshedAt.set(key, Date.now());
    }
  };

  const runWakeRefreshes = (state: CoordinatorState, registry: AtomRegistry.AtomRegistry): void => {
    const now = Date.now();
    // Drop stale cooldown records for checkouts that are no longer mounted.
    for (const [key, at] of state.lastRefreshedAt) {
      if (!state.activeTargets.has(key) && now - at >= wakeCooldownMs) {
        state.lastRefreshedAt.delete(key);
      }
    }
    const keys: Array<string> = [];
    for (const key of state.activeTargets.keys()) {
      if (state.inFlight.has(key)) continue;
      const last = state.lastRefreshedAt.get(key);
      if (wakeCooldownMs > 0 && last !== undefined && now - last < wakeCooldownMs) continue;
      keys.push(key);
    }
    if (keys.length === 0) return;
    const concurrency = Number.isFinite(wakeMaxConcurrency)
      ? Math.max(1, Math.min(Math.floor(wakeMaxConcurrency), keys.length))
      : keys.length;
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const key = keys[next++];
        if (key === undefined) return;
        // The target may have unmounted or another refresh may own it while queued.
        if (!state.activeTargets.has(key) || state.inFlight.has(key)) continue;
        await refreshTarget(state, registry, key).catch(() => undefined);
      }
    };
    void Promise.all(Array.from({ length: concurrency }, () => worker()));
  };

  const ensureWakeSubscription = (
    state: CoordinatorState,
    registry: AtomRegistry.AtomRegistry,
  ): void => {
    const subscribeWake = input.subscribeWake;
    if (subscribeWake === undefined || state.unsubscribeWake !== undefined) return;
    state.unsubscribeWake = subscribeWake(() => {
      if (state.wakeTimer !== undefined) clearTimeout(state.wakeTimer);
      state.wakeTimer = setTimeout(() => {
        state.wakeTimer = undefined;
        runWakeRefreshes(state, registry);
      }, wakeDebounceMs);
    });
  };

  const teardownWake = (state: CoordinatorState): void => {
    if (state.wakeTimer !== undefined) {
      clearTimeout(state.wakeTimer);
      state.wakeTimer = undefined;
    }
    const unsubscribe = state.unsubscribeWake;
    state.unsubscribeWake = undefined;
    unsubscribe?.();
  };

  const family = Atom.family((key: string) => {
    const target = targets.get(key);
    if (target === undefined) {
      throw new Error(`Unknown VCS status revalidation target: ${key}`);
    }
    const { environmentId } = target;

    const registrationAtom = Atom.make((get) => {
      const state = coordinatorFor(get.registry);
      state.activeTargets.set(key, { target });
      ensureWakeSubscription(state, get.registry);
      get.addFinalizer(() => {
        state.activeTargets.delete(key);
        if (state.activeTargets.size === 0) {
          teardownWake(state);
        }
      });
    }).pipe(Atom.withLabel(`vcs-status-revalidation:registration:${key}`));

    return Atom.make((get) => {
      get(registrationAtom);
      const connected = input.connected;
      // Rebuilds only when the connection flag flips, so each reconnect refreshes
      // once. Reconnects bypass the wake cooldown but still reuse in-flight dedupe.
      if (connected !== undefined && get(connected(environmentId))) {
        void refreshTarget(coordinatorFor(get.registry), get.registry, key, {
          force: true,
        }).catch(() => undefined);
      }
    }).pipe(Atom.withLabel(`vcs-status-revalidation:${key}`));
  });

  const idle = Atom.make<void>(undefined).pipe(Atom.withLabel("vcs-status-revalidation:idle"));
  return (rawTarget: VcsStatusRevalidationTarget | null): Atom.Atom<void> => {
    if (rawTarget === null) return idle;
    const key = keyOf(rawTarget);
    targets.set(key, {
      environmentId: rawTarget.environmentId,
      cwd: rawTarget.cwd,
    });
    return family(key);
  };
}
