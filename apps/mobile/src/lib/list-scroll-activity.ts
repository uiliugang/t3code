import * as Effect from "effect/Effect";

const DEFAULT_SCROLL_OWNER = {};
const activeScrollers = new Set<object>();
const idleWaiters = new Set<() => void>();
const backgroundWaiters = new Set<() => void>();
let appBackgrounded = false;

export function isAppBackgrounded(): boolean {
  return appBackgrounded;
}

export function setAppBackgrounded(backgrounded: boolean): void {
  appBackgrounded = backgrounded;
  if (!backgrounded) return;
  resetListScrolling();
  if (backgroundWaiters.size === 0) return;
  const waiters = Array.from(backgroundWaiters);
  backgroundWaiters.clear();
  for (const notify of waiters) {
    notify();
  }
}

export const awaitAppBackgrounded: Effect.Effect<void> = Effect.suspend(() => {
  if (appBackgrounded) return Effect.void;
  return Effect.callback<void>((resume) => {
    const onBackground = () => resume(Effect.void);
    backgroundWaiters.add(onBackground);
    return Effect.sync(() => {
      backgroundWaiters.delete(onBackground);
    });
  });
});

export function isListScrolling(): boolean {
  return activeScrollers.size > 0;
}

export function setListScrolling(scrolling: boolean, owner: object = DEFAULT_SCROLL_OWNER): void {
  if (scrolling) {
    if (appBackgrounded) return;
    activeScrollers.add(owner);
    return;
  }
  if (!activeScrollers.delete(owner) || activeScrollers.size > 0) {
    return;
  }
  if (idleWaiters.size === 0) return;
  const waiters = Array.from(idleWaiters);
  idleWaiters.clear();
  for (const notify of waiters) {
    notify();
  }
}

export function resetListScrolling(): void {
  if (activeScrollers.size === 0) return;
  activeScrollers.clear();
  if (idleWaiters.size === 0) return;
  const waiters = Array.from(idleWaiters);
  idleWaiters.clear();
  for (const notify of waiters) {
    notify();
  }
}

export const waitUntilScrollIdle: Effect.Effect<void> = Effect.suspend(() => {
  if (appBackgrounded || !isListScrolling()) return Effect.void;
  return Effect.callback<void>((resume) => {
    const onIdle = () => resume(Effect.void);
    idleWaiters.add(onIdle);
    return Effect.sync(() => {
      idleWaiters.delete(onIdle);
    });
  });
});
