// Inlined until @t3tools/client-runtime/thread-jump-hints is merged (Wave 2C).
const THREAD_JUMP_HINT_SHOW_DELAY_MS = 200;
const THREAD_JUMP_SLOTS = 9;

export interface ThreadJumpHints {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => boolean;
  readonly setModifierHeld: (held: boolean) => void;
  readonly order: (liveKeys: ReadonlyArray<string>) => ReadonlyArray<string>;
}

export function createThreadJumpHints(delayMs = THREAD_JUMP_HINT_SHOW_DELAY_MS): ThreadJumpHints {
  const listeners = new Set<() => void>();
  let held = false;
  let visible = false;
  let frozen: ReadonlyArray<string> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const setVisible = (next: boolean) => {
    if (visible === next) return;
    visible = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => visible,
    setModifierHeld: (next) => {
      if (held === next) return;
      held = next;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      frozen = null;
      if (!next) {
        setVisible(false);
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        setVisible(true);
      }, delayMs);
    },
    order: (liveKeys) => {
      if (!visible) return liveKeys;
      frozen ??= liveKeys.slice(0, THREAD_JUMP_SLOTS);
      return frozen;
    },
  };
}

function threadJumpHintLabel(index: number, platform: "ios" | "android"): string {
  return platform === "ios" ? `⌘${index + 1}` : `Ctrl+${index + 1}`;
}

export function threadJumpHintLabels(
  order: ReadonlyArray<string>,
  platform: "ios" | "android",
): ReadonlyMap<string, string> {
  return new Map(
    order
      .slice(0, THREAD_JUMP_SLOTS)
      .map((key, index) => [key, threadJumpHintLabel(index, platform)] as const),
  );
}
