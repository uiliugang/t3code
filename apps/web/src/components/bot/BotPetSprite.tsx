import {
  BOT_PET_SPRITESHEET_COLS,
  BOT_PET_SPRITESHEET_ROWS,
  BOT_PET_SPRITESHEET_V2_ROWS,
  resolveSpriteSheetLookCell,
  type BotPetSpriteSheetAnimation,
  type BotPetSpriteSheetLayout,
} from "@t3tools/contracts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  getDocumentActivity,
  subscribeDocumentActivity,
  type DocumentActivity,
} from "../../lib/documentActivity";
import { observeResize } from "../../lib/observeResize";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import type { BotPetVisualState } from "./botPetState";

const POINTER_LOOK_THROTTLE_MS = 75;
const POINTER_LOOK_IDLE_RESET_MS = 2_600;
const POINTER_LOOK_WORKING_RESET_MS = 1_100;
const POINTER_LOOK_DEADZONE_SQ = 14 * 14;
const HOVER_WAVE_COOLDOWN_MS = 1_500;
const ACTIVE_DOCUMENT_ACTIVITY: DocumentActivity = { visible: true, focused: true };

interface ActiveGesture {
  readonly kind: "waving" | "jumping";
  readonly frame: number;
}

type CursorLookVisualState = "idle" | "working";

interface LookCell {
  readonly row: 9 | 10;
  readonly col: number;
  readonly visualState: CursorLookVisualState;
}

function animationForVisualState(visualState: BotPetVisualState): BotPetSpriteSheetAnimation {
  switch (visualState) {
    case "working":
      return "working";
    case "attention":
      return "attention";
    case "stuck":
      return "stuck";
    case "celebrate":
      return "celebrate";
    default:
      return "idle";
  }
}

/**
 * Discrete low-FPS sprite-sheet player for Codex-compatible 8×9 (v1) and 8×11 (v2) Bot pets.
 * Automatically pauses when hidden, offline, or when reduced motion is enabled; when `interactive`
 * is true it also supports hover waving, click jumping, and v2 16-direction cursor tracking.
 */
export function BotPetSprite({
  sheetUrl,
  layout,
  visualState,
  interactive = false,
  jumpNonce = 0,
  overrideAnimation,
  className,
}: {
  readonly sheetUrl: string;
  readonly layout?: BotPetSpriteSheetLayout | undefined;
  readonly visualState: BotPetVisualState;
  readonly interactive?: boolean | undefined;
  readonly jumpNonce?: number | undefined;
  readonly overrideAnimation?: BotPetSpriteSheetAnimation | undefined;
  readonly className?: string | undefined;
}) {
  const ownerWindow = useOwnerWindow();
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const lastWaveAtRef = useRef(Number.NEGATIVE_INFINITY);
  const lastPointerAtRef = useRef(Number.NEGATIVE_INFINITY);
  const lookResetTimerRef = useRef<number | null>(null);

  const cols = layout?.cols ?? BOT_PET_SPRITESHEET_COLS;
  const rows = layout?.rows ?? BOT_PET_SPRITESHEET_V2_ROWS;

  const reducedMotion = useSyncExternalStore(
    (onStoreChange) => {
      if (typeof ownerWindow.matchMedia !== "function") return () => {};
      const mq = ownerWindow.matchMedia("(prefers-reduced-motion: reduce)");
      mq.addEventListener("change", onStoreChange);
      return () => mq.removeEventListener("change", onStoreChange);
    },
    () =>
      typeof ownerWindow.matchMedia === "function"
        ? ownerWindow.matchMedia("(prefers-reduced-motion: reduce)").matches
        : false,
    () => false,
  );
  const documentActivity = useSyncExternalStore(
    (onStoreChange) => subscribeDocumentActivity(onStoreChange, ownerWindow),
    () => getDocumentActivity(ownerWindow),
    () => ACTIVE_DOCUMENT_ACTIVITY,
  );
  const [loopFrame, setLoopFrame] = useState(0);
  const [gesture, setGesture] = useState<ActiveGesture | null>(null);
  const [lookCell, setLookCell] = useState<LookCell | null>(null);
  const [handledJumpNonce, setHandledJumpNonce] = useState(jumpNonce);

  const canAnimate =
    documentActivity.visible &&
    documentActivity.focused &&
    !reducedMotion &&
    visualState !== "offline";

  if (jumpNonce !== handledJumpNonce) {
    setHandledJumpNonce(jumpNonce);
    if (interactive && jumpNonce > 0 && canAnimate) {
      setLookCell(null);
      setGesture({ kind: "jumping", frame: 0 });
    }
  }
  if (gesture !== null && !canAnimate) {
    setGesture(null);
  }
  const baseAnimation: BotPetSpriteSheetAnimation =
    overrideAnimation ?? animationForVisualState(visualState);
  const activeGesture = canAnimate && interactive ? gesture : null;
  const lookVisualState: CursorLookVisualState | null =
    visualState === "idle" || visualState === "working" ? visualState : null;
  const canLookAtCursor =
    canAnimate &&
    interactive &&
    overrideAnimation === undefined &&
    rows >= BOT_PET_SPRITESHEET_V2_ROWS &&
    lookVisualState !== null &&
    activeGesture === null;

  if (lookCell !== null && (!canLookAtCursor || lookCell.visualState !== lookVisualState)) {
    setLookCell(null);
  }

  const activeLookCell =
    canLookAtCursor && lookCell !== null && lookCell.visualState === lookVisualState
      ? lookCell
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- steps a one-shot hover-wave or click-jump gesture on discrete intervals
  useEffect(() => {
    if (activeGesture === null) return;
    const spec = BOT_PET_SPRITESHEET_ROWS[activeGesture.kind];
    const timer = ownerWindow.setTimeout(() => {
      setGesture((current) => {
        if (current === null || current.kind !== activeGesture.kind) return current;
        const nextFrame = current.frame + 1;
        return nextFrame < spec.frameCount ? { kind: current.kind, frame: nextFrame } : null;
      });
    }, spec.frameMs);
    return () => ownerWindow.clearTimeout(timer);
  }, [activeGesture, ownerWindow]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- steps the active state animation row at discrete low FPS
  useEffect(() => {
    if (!canAnimate || activeGesture !== null || activeLookCell !== null) return;
    const spec = BOT_PET_SPRITESHEET_ROWS[baseAnimation];
    if (spec.frameCount <= 1) return;
    const timer = ownerWindow.setInterval(() => {
      setLoopFrame((prev) => (prev + 1) % spec.frameCount);
    }, spec.frameMs);
    return () => ownerWindow.clearInterval(timer);
  }, [activeGesture, activeLookCell, baseAnimation, canAnimate, ownerWindow]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks pointer position on ownerWindow for v2 16-direction cursor look
  useEffect(() => {
    if (!canLookAtCursor || lookVisualState === null) return;
    lastPointerAtRef.current = Number.NEGATIVE_INFINITY;
    const resetMs =
      lookVisualState === "working" ? POINTER_LOOK_WORKING_RESET_MS : POINTER_LOOK_IDLE_RESET_MS;
    let cachedCenter: { readonly x: number; readonly y: number } | null = null;
    const invalidateCenter = () => {
      cachedCenter = null;
    };

    const scheduleIdleReturn = () => {
      if (lookResetTimerRef.current !== null) {
        ownerWindow.clearTimeout(lookResetTimerRef.current);
      }
      lookResetTimerRef.current = ownerWindow.setTimeout(() => {
        lookResetTimerRef.current = null;
        setLookCell(null);
      }, resetMs);
    };

    const onPointerMove = (event: PointerEvent) => {
      const now = ownerWindow.performance.now();
      if (now - lastPointerAtRef.current < POINTER_LOOK_THROTTLE_MS) return;
      lastPointerAtRef.current = now;
      if (cachedCenter === null) {
        const node = containerRef.current;
        if (node === null) return;
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        cachedCenter = {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
      }
      const dx = event.clientX - cachedCenter.x;
      const dy = event.clientY - cachedCenter.y;
      if (dx * dx + dy * dy < POINTER_LOOK_DEADZONE_SQ) return;
      const next = resolveSpriteSheetLookCell(dx, dy, rows);
      if (next === null) return;
      scheduleIdleReturn();
      setLookCell((current) =>
        current !== null &&
        current.row === next.row &&
        current.col === next.col &&
        current.visualState === lookVisualState
          ? current
          : { ...next, visualState: lookVisualState },
      );
    };

    const onPointerLeave = () => {
      if (lookResetTimerRef.current !== null) {
        ownerWindow.clearTimeout(lookResetTimerRef.current);
        lookResetTimerRef.current = null;
      }
      setLookCell(null);
    };

    const node = containerRef.current;
    const observedElements =
      node === null ? [] : node.parentElement !== null ? [node, node.parentElement] : [node];
    const stopObservingResize =
      observedElements.length > 0 ? observeResize(observedElements, invalidateCenter) : () => {};

    ownerWindow.addEventListener("pointermove", onPointerMove, { passive: true, capture: true });
    ownerWindow.addEventListener("resize", invalidateCenter, { passive: true });
    ownerWindow.addEventListener("scroll", invalidateCenter, { passive: true, capture: true });
    ownerWindow.document.documentElement.addEventListener("pointerleave", onPointerLeave);
    return () => {
      stopObservingResize();
      ownerWindow.removeEventListener("pointermove", onPointerMove, { capture: true });
      ownerWindow.removeEventListener("resize", invalidateCenter);
      ownerWindow.removeEventListener("scroll", invalidateCenter, { capture: true });
      ownerWindow.document.documentElement.removeEventListener("pointerleave", onPointerLeave);
      if (lookResetTimerRef.current !== null) {
        ownerWindow.clearTimeout(lookResetTimerRef.current);
        lookResetTimerRef.current = null;
      }
    };
  }, [canLookAtCursor, lookVisualState, ownerWindow, rows]);

  const handlePointerEnter = () => {
    if (!canAnimate || !interactive || overrideAnimation !== undefined) return;
    if (visualState === "stuck" || visualState === "attention") return;
    if (activeGesture?.kind === "jumping") return;
    const now = ownerWindow.performance.now();
    if (now - lastWaveAtRef.current < HOVER_WAVE_COOLDOWN_MS) return;
    lastWaveAtRef.current = now;
    setLookCell(null);
    setGesture({ kind: "waving", frame: 0 });
  };

  let row: number;
  let col: number;
  let spriteMode: string;

  if (visualState === "offline" || !canAnimate) {
    const spec = BOT_PET_SPRITESHEET_ROWS[baseAnimation];
    row = spec.row;
    col = 0;
    spriteMode = visualState === "offline" ? "offline" : baseAnimation;
  } else if (activeGesture !== null) {
    const spec = BOT_PET_SPRITESHEET_ROWS[activeGesture.kind];
    row = spec.row;
    col = activeGesture.frame % spec.frameCount;
    spriteMode = activeGesture.kind;
  } else if (activeLookCell !== null) {
    row = activeLookCell.row;
    col = activeLookCell.col;
    spriteMode = "look";
  } else {
    const spec = BOT_PET_SPRITESHEET_ROWS[baseAnimation];
    row = spec.row;
    col = loopFrame % spec.frameCount;
    spriteMode = baseAnimation;
  }

  return (
    <span
      ref={containerRef}
      data-bot-pet-sprite="true"
      data-sprite-mode={spriteMode}
      data-sprite-row={row}
      data-sprite-col={col}
      data-sprite-rows={rows}
      onPointerEnter={interactive ? handlePointerEnter : undefined}
      className={cn(
        "inline-flex size-12 shrink-0 items-center justify-center overflow-hidden select-none",
        visualState === "offline" && "opacity-45",
        className,
      )}
    >
      <span className="relative block h-full aspect-[12/13] overflow-hidden">
        <img
          src={sheetUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="pointer-events-none absolute top-0 left-0 block max-h-none max-w-none select-none"
          style={{
            width: `${cols * 100}%`,
            height: `${rows * 100}%`,
            transform: `translate3d(-${(col / cols) * 100}%, -${(row / rows) * 100}%, 0)`,
          }}
        />
      </span>
    </span>
  );
}
