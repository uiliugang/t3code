import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useLayoutEffect, useRef } from "react";

import { readLocalStorageValue, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { observeResize } from "../../lib/observeResize";

const DRAG_THRESHOLD = 6;
const RIM_OVERLAP = 3;
// Includes the overhanging count badge and its ring.
const CLEARANCE = 8;

interface Grip {
  id: number;
  startX: number;
  startY: number;
  offsetX: number;
  offsetY: number;
  x: number;
  y: number;
  dragging: boolean;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function nearestSeat(
  left: number,
  right: number,
  width: number,
  preferred: number,
  obstacles: DOMRect[],
) {
  let best: { x: number; left: number; right: number } | null = null;
  const sorted = obstacles.toSorted((a, b) => a.left - b.left);
  for (const obstacle of [...sorted, null]) {
    const end = obstacle ? Math.min(right, obstacle.left - CLEARANCE) : right;
    if (end - left >= width) {
      const x = clamp(preferred, left, end - width);
      if (!best || Math.abs(x - preferred) < Math.abs(best.x - preferred)) {
        best = { x, left, right: end };
      }
    }
    if (obstacle) left = Math.max(left, obstacle.right + CLEARANCE);
  }
  return best;
}

function mountDock(root: HTMLDivElement, button: HTMLButtonElement, environmentId: EnvironmentId) {
  const view = root.ownerDocument.defaultView ?? window;
  const host = root.parentElement!;
  const surface = host.querySelector("[data-chat-composer-main-surface]") ?? host;
  const stack = root.closest("[data-chat-composer-stack]") ?? surface;
  const canvas = root.closest("[data-chat-canvas]");
  const key = `t3code:bot-composer-pet:${environmentId}`;
  let ratio = clamp(readLocalStorageValue(key, 1, Schema.Finite), 0, 1);
  let grip: Grip | null = null;
  let suppressClick = false;
  let frame = 0;
  let snap: Animation | undefined;
  let bubble: HTMLElement | null = null;
  let obstacles: Element[] = [];

  function paint(drop = false) {
    const rim = surface.getBoundingClientRect();
    const bounds = canvas?.getBoundingClientRect();
    const viewport = view.visualViewport;
    const vx = viewport?.offsetLeft ?? 0;
    const vy = viewport?.offsetTop ?? 0;
    const width = root.offsetWidth;
    const height = root.offsetHeight;
    const left = Math.max(bounds?.left ?? 0, vx) + CLEARANCE;
    const right =
      Math.min(bounds?.right ?? view.innerWidth, vx + (viewport?.width ?? view.innerWidth)) -
      CLEARANCE;
    const top = Math.max(bounds?.top ?? vy, vy) + CLEARANCE;
    const bottom = Math.min(
      bounds?.bottom ?? view.innerHeight,
      vy + (viewport?.height ?? view.innerHeight),
    );
    const dockY = rim.top + RIM_OVERLAP - height;
    const drag = grip?.dragging ? grip : null;
    const freeX = drag ? clamp(drag.x - drag.offsetX, left, right - width) : 0;
    const freeY = drag ? clamp(drag.y - drag.offsetY, top, bottom - height) : dockY;
    const dragging = drag !== null && !drop;
    const y = dragging ? freeY : dockY;
    const desired = drop ? freeX + width / 2 : rim.left + ratio * rim.width;
    const inset = Math.min(16, Math.max(0, (rim.width - width) / 2));
    const seat = dragging
      ? { x: freeX, left, right }
      : nearestSeat(
          Math.max(left, rim.left + inset),
          Math.min(right, rim.right - inset),
          width,
          desired - width / 2,
          obstacles
            .map((node) => node.getBoundingClientRect())
            .filter((rect) => rect.width && rect.bottom > y - CLEARANCE && rect.top < y + height),
        );
    if (
      !seat ||
      !width ||
      !rim.width ||
      right - left < width ||
      (bounds && (y < top || y + height > bottom))
    ) {
      root.style.visibility = "hidden";
      return;
    }

    const bubbleWidth = bubble?.offsetWidth ?? 0;
    const transform = `translate3d(${seat.x - rim.left}px, ${y - rim.top}px, 0)`;
    root.style.visibility = "";
    root.style.transform = transform;
    if (bubble) {
      const flip = seat.x - seat.left < bubbleWidth;
      bubble.toggleAttribute("data-flipped", flip);
      bubble.style.visibility = flip && seat.right - seat.x - width < bubbleWidth ? "hidden" : "";
    }
    if (!drop) return;

    // Save the intended center, not a temporary displacement around another control.
    if (desired >= rim.right - inset - width / 2) ratio = 1;
    else if (desired <= rim.left + inset + width / 2) ratio = 0;
    else ratio = (desired - rim.left) / rim.width;
    writeLocalStorageValue(key, ratio, 1, Schema.Finite);
    if (!view.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const from = `translate3d(${freeX - rim.left}px, ${freeY - rim.top}px, 0)`;
      snap = root.animate([{ transform: from }, { transform }], {
        duration: 150,
        easing: "ease-out",
      });
    }
  }

  function update(event: PointerEvent) {
    if (event.pointerId !== grip?.id) return;
    grip.x = event.clientX;
    grip.y = event.clientY;
    if (!grip.dragging) {
      if (Math.hypot(grip.x - grip.startX, grip.y - grip.startY) < DRAG_THRESHOLD) return;
      grip.dragging = true;
      snap?.cancel();
    }
    if (frame || event.type === "pointerup") return;
    frame = view.requestAnimationFrame(() => {
      frame = 0;
      paint();
    });
  }

  function finish(cancel: boolean) {
    if (!grip) return;
    view.cancelAnimationFrame(frame);
    frame = 0;
    suppressClick = cancel || grip.dragging;
    if (grip.dragging && !cancel) paint(true);
    if (!grip.dragging && snap?.playState === "paused") snap.play();
    const id = grip.id;
    grip = null;
    if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
    view.removeEventListener("blur", cancelGrip);
    view.removeEventListener("keydown", onKeyDown, true);
    if (cancel) paint();
  }

  function cancelGrip() {
    finish(true);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancelGrip();
  }

  function onPointerDown(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || grip) return;
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
    const rect = root.getBoundingClientRect();
    if (snap?.playState === "running") snap.pause();
    suppressClick = false;
    grip = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      x: event.clientX,
      y: event.clientY,
      dragging: false,
    };
    view.addEventListener("blur", cancelGrip);
    view.addEventListener("keydown", onKeyDown, true);
  }

  function onPointerUp(event: PointerEvent) {
    if (event.pointerId !== grip?.id) return;
    update(event);
    finish(false);
  }

  function onCancel(event: PointerEvent) {
    if (event.pointerId === grip?.id && event.target === button) cancelGrip();
  }

  function onClick(event: MouseEvent) {
    // Keyboard and assistive activation may arrive without a new pointerdown.
    if (!suppressClick || event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  const events = new AbortController();
  const { signal } = events;
  button.addEventListener("pointerdown", onPointerDown, { signal });
  button.addEventListener("pointermove", update, { signal });
  button.addEventListener("pointerup", onPointerUp, { signal });
  button.addEventListener("pointercancel", onCancel, { signal });
  button.addEventListener("lostpointercapture", onCancel, { signal });
  button.addEventListener("click", onClick, { signal });
  const reposition = () => paint();
  view.addEventListener("resize", reposition, { signal });
  view.visualViewport?.addEventListener("resize", reposition, { signal });
  view.visualViewport?.addEventListener("scroll", reposition, { signal });
  return {
    observe() {
      bubble = root.querySelector("[data-pet-bubble]");
      obstacles = Array.from(
        stack.querySelectorAll(
          "[data-composer-shoulder-tab], [data-slot=composer-banner-actions], [data-chat-composer-dictation-pill] > *",
        ),
      );
      const scroll = canvas?.querySelector("[data-scroll-to-end]");
      if (scroll) obstacles.push(scroll);
      const targets = [root, surface, stack, ...obstacles];
      if (canvas) targets.push(canvas);
      if (bubble) targets.push(bubble);
      paint();
      return observeResize(targets, reposition);
    },
    dispose() {
      events.abort();
      cancelGrip();
      snap?.cancel();
    },
  };
}

export function useComposerPetDock({
  environmentId,
  hasBubble,
  hasStash,
  hasScrollButton,
  hasDictation,
}: {
  environmentId: EnvironmentId | undefined;
  hasBubble: boolean;
  hasStash: boolean;
  hasScrollButton: boolean;
  hasDictation: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const dock = useRef<ReturnType<typeof mountDock> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pointer capture and viewport listeners belong to this mounted anchor
  useLayoutEffect(() => {
    const root = rootRef.current;
    const button = root?.querySelector<HTMLButtonElement>(":scope > button");
    if (!root || !button || !environmentId) return;
    const mounted = mountDock(root, button, environmentId);
    dock.current = mounted;
    return () => {
      dock.current = null;
      mounted.dispose();
    };
  }, [environmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rebind geometry observers as adjacent controls mount or unmount, without interrupting a grip
  useLayoutEffect(() => {
    return dock.current?.observe();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- these flags track DOM presence
  }, [environmentId, hasBubble, hasStash, hasScrollButton, hasDictation]);
  return rootRef;
}
