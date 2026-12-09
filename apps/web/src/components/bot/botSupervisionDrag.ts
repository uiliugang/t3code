import type { BotIconId, EnvironmentId } from "@t3tools/contracts";
import { type RefObject, useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { SidebarPointerSensor } from "../Sidebar.pointer";

const BOT_SUPERVISION_DROP_EVENT = "t3-bot-supervision-drop";

const DROP_TARGET_ATTRIBUTE = "data-bot-supervision-drop";
const DROP_OVER_ATTRIBUTE = "data-bot-supervision-over";
const DRAG_SOURCE_ATTRIBUTE = "data-bot-supervision-drag-source";
const BOT_DRAG_DISTANCE = 6;

export interface BotSupervisionDragPayload {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly botIcon: BotIconId;
}

export interface BotSupervisionDragGhostState extends BotSupervisionDragPayload {
  readonly x: number;
  readonly y: number;
  readonly overTargetKey: string | null;
}

let ghost: BotSupervisionDragGhostState | null = null;
const listeners = new Set<() => void>();

function setGhost(next: BotSupervisionDragGhostState | null) {
  if (ghost === next) return;
  ghost = next;
  for (const listener of listeners) listener();
}

export function useBotSupervisionDragGhost(): BotSupervisionDragGhostState | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => ghost,
    () => null,
  );
}

let overTarget: HTMLElement | null = null;

function findDropTarget(point: { x: number; y: number }): HTMLElement | null {
  const element = document.elementFromPoint(point.x, point.y);
  if (!element) return null;
  if (element.closest(`[${DRAG_SOURCE_ATTRIBUTE}]`)) return null;
  return element.closest<HTMLElement>(`[${DROP_TARGET_ATTRIBUTE}]`) ?? null;
}

export function moveBotSupervisionDrag(
  point: { x: number; y: number },
  payload: BotSupervisionDragPayload,
) {
  const target = findDropTarget(point);
  if (target !== overTarget) {
    overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
    target?.setAttribute(DROP_OVER_ATTRIBUTE, "true");
    overTarget = target;
  }
  const overTargetKey = target?.getAttribute(DROP_TARGET_ATTRIBUTE) ?? null;
  setGhost({
    ...payload,
    x: point.x,
    y: point.y,
    overTargetKey,
  });
}

export function endBotSupervisionDrag() {
  overTarget?.removeAttribute(DROP_OVER_ATTRIBUTE);
  overTarget = null;
  setGhost(null);
}

export function dropBotSupervision(
  point: { x: number; y: number },
  payload: BotSupervisionDragPayload,
): boolean {
  const target = findDropTarget(point);
  if (!target) return false;
  target.dispatchEvent(new CustomEvent(BOT_SUPERVISION_DROP_EVENT, { detail: payload }));
  return true;
}

export function startBotSupervisionPointerDrag(
  event: PointerEvent,
  payload: BotSupervisionDragPayload,
) {
  if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch") return;
  return new SidebarPointerSensor({
    event,
    active: `bot:${payload.environmentId}`,
    options: {
      distance: BOT_DRAG_DISTANCE,
      onAttach: () => {},
      onFinish: endBotSupervisionDrag,
      onDrop: (point) => dropBotSupervision(point, payload),
    },
    onStart: () => {},
    onMove: (point) => moveBotSupervisionDrag(point, payload),
    onPending: () => {},
    onAbort: () => {},
    onCancel: () => {},
    onEnd: () => {},
  });
}

export function botSupervisionDropTargetProps(targetKey: string) {
  return { [DROP_TARGET_ATTRIBUTE]: targetKey } as const;
}

export function botSupervisionDragSourceProps() {
  return { [DRAG_SOURCE_ATTRIBUTE]: "true" } as const;
}

export function useBotSupervisionDrop(
  targetRef: RefObject<EventTarget | null>,
  environmentId: EnvironmentId,
  targetKey: string,
  onDrop: (payload: BotSupervisionDragPayload, isActive: () => boolean) => void,
) {
  const handleDrop = useEffectEvent(onDrop);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the conversation container to bot supervision drop events and guards async completion
  useEffect(() => {
    const target = targetRef.current;
    if (!target) return;
    let active = true;
    const listener = (event: Event) =>
      handleDrop((event as CustomEvent<BotSupervisionDragPayload>).detail, () => active);
    target.addEventListener(BOT_SUPERVISION_DROP_EVENT, listener);
    return () => {
      active = false;
      target.removeEventListener(BOT_SUPERVISION_DROP_EVENT, listener);
    };
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new environment or target ends the previous listener, so isActive reports false to drops still in flight for it.
    environmentId,
    targetKey,
    targetRef,
  ]);
}
