import { Atom } from "effect/reactivity";

// Several machines can answer in consecutive frames. Bound the wait from the first update so
// a slow machine or a steady stream of changes cannot starve the list.
const GROUP_WINDOW_MS = 50;
const pending = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let backgrounded = false;

function publish() {
  timer = undefined;
  const updates = [...pending];
  pending.clear();
  Atom.batch(() => {
    for (const update of updates) update();
  });
}

export function setThreadListBackgrounded(value: boolean) {
  backgrounded = value;
  if (value && timer !== undefined) {
    clearTimeout(timer);
    publish();
  }
}

/** For values shown in the list only. Commands and permission checks read the source directly. */
export function groupThreadListUpdates<A>(source: Atom.Atom<A>) {
  return Atom.readable((get) => {
    const update = () => get.setSelf(get.once(source));
    get.addFinalizer(() => pending.delete(update));
    get.subscribe(source, () => {
      if (backgrounded) return update();
      pending.add(update);
      timer ??= setTimeout(publish, GROUP_WINDOW_MS);
    });
    return get.once(source);
  });
}
