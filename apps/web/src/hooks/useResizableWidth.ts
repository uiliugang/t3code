import * as Schema from "effect/Schema";
import { type PointerEvent as ReactPointerEvent, useLayoutEffect, useState } from "react";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "./useLocalStorage";
import { useResizeDrag } from "./useResizeDrag";
import { useStableCallback } from "./useStableCallback";

const WidthSchema = Schema.Finite;

/** The host must size itself from this custom property. */
export const RESIZABLE_WIDTH_PROPERTY = "--resizable-width";

export interface UseResizableWidthOptions {
  readonly storageKey: string;
  readonly defaultWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly edge: "left" | "right";
  /**
   * Persists the panel as its share of the row instead of a pixel width, so it keeps that
   * share as the row grows or shrinks. `rowWidth` is null until the row is measured; the
   * panel then uses `defaultWidth` so a stored fraction is never read as pixels.
   */
  readonly ratio?:
    | { readonly rowWidth: number | null; readonly defaultFraction: number }
    | undefined;
}

export interface ResizableWidthHandlers {
  readonly ref: (node: HTMLElement | null) => (() => void) | undefined;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void;
}

/** Uses the current default until a width is chosen; persists on drag end, not every frame. */
export function useResizableWidth(options: UseResizableWidthOptions): {
  readonly width: number;
  readonly setWidth: (width: number) => void;
  /** Clears a chosen width so the default (or default fraction) applies again. */
  readonly resetWidth: () => void;
  readonly handlers: ResizableWidthHandlers;
} {
  const { storageKey, defaultWidth, minWidth, maxWidth, edge, ratio } = options;
  const ratioRow = ratio?.rowWidth != null && ratio.rowWidth > 0 ? ratio.rowWidth : null;
  // A ratio panel starts at its default share of the row; the row is measured before paint.
  const ratioDefaultWidth =
    ratio !== undefined && ratioRow !== null
      ? Math.round(ratioRow * ratio.defaultFraction)
      : defaultWidth;

  const clamp = (value: number, fallback: number): number => {
    if (!Number.isFinite(value)) return fallback;
    return Math.max(minWidth, Math.min(maxWidth, value));
  };
  const resolveWidth = (persisted: number | null): number => {
    if (ratio === undefined) return clamp(persisted ?? defaultWidth, defaultWidth);
    if (ratioRow === null) return clamp(defaultWidth, defaultWidth);
    const fraction =
      persisted !== null && Number.isFinite(persisted) && persisted > 0 && persisted < 1
        ? persisted
        : ratio.defaultFraction;
    return clamp(Math.round(fraction * ratioRow), clamp(ratioDefaultWidth, defaultWidth));
  };

  const readWidth = (): number | null => {
    if (typeof window === "undefined") return null;
    try {
      return getLocalStorageItem(storageKey, WidthSchema);
    } catch (error) {
      console.error("Could not read persisted panel width.", error);
      return null;
    }
  };
  const [widthState, setWidthState] = useState(() => ({ storageKey, width: readWidth() }));
  if (widthState.storageKey !== storageKey) {
    setWidthState({ storageKey, width: readWidth() });
  }

  const clampedWidth = resolveWidth(widthState.width);
  const restoreWidth = useStableCallback((host: HTMLElement | null) => {
    host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${clampedWidth}px`);
  });

  const commitWidth = (nextStorageKey: string, nextWidth: number) => {
    // Resizing remains usable for this session when browser storage is unavailable.
    setWidthState({ storageKey: nextStorageKey, width: nextWidth });
    try {
      setLocalStorageItem(nextStorageKey, nextWidth, WidthSchema);
    } catch (error) {
      console.error("Could not persist panel width.", error);
    }
  };

  const drag = useResizeDrag<HTMLElement>((event) => {
    const host = event.currentTarget.parentElement;
    // Disable drag transitions through transition-property; the host renders transition-duration.
    host?.style.setProperty("transition-property", "none");
    // The drag commits to the key and width it started from, even if the panel
    // switches keys before the pointer is released.
    const startStorageKey = storageKey;
    const startWidth = clampedWidth;
    // A ratio panel stores the pointer's share of the row it started in.
    const startRatioRow = ratioRow;
    return {
      width: startWidth,
      edge,
      bounds: { min: minWidth, max: maxWidth },
      resize(nextWidth) {
        host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${nextWidth}px`);
        return nextWidth;
      },
      finish(finalWidth, moved) {
        if (!moved) {
          restoreWidth(host);
        } else if (ratio !== undefined) {
          if (startRatioRow !== null) commitWidth(startStorageKey, finalWidth / startRatioRow);
        } else {
          commitWidth(startStorageKey, finalWidth);
        }
      },
      cleanup(committed) {
        host?.style.removeProperty("transition-property");
        if (!committed) host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${startWidth}px`);
      },
    };
  });

  // Bounds can change mid-drag (sidebar opens, window narrows), and the render
  // that carries them rewrites the committed width, so re-apply the live pointer position.
  const { refresh } = drag;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reapplies the live drag pointer position to the DOM before paint when the bounds change
  useLayoutEffect(() => refresh({ min: minWidth, max: maxWidth }), [refresh, minWidth, maxWidth]);

  const resetWidth = () => {
    setWidthState({ storageKey, width: null });
    try {
      removeLocalStorageItem(storageKey);
    } catch (error) {
      console.error("Could not clear persisted panel width.", error);
    }
  };

  return {
    width: clampedWidth,
    setWidth: (value) => {
      const clamped = clamp(value, defaultWidth);
      if (ratio !== undefined) {
        if (ratioRow !== null) commitWidth(storageKey, clamped / ratioRow);
        return;
      }
      commitWidth(storageKey, clamped);
    },
    resetWidth,
    handlers: {
      ref: drag.ref,
      onPointerDown: drag.onPointerDown,
      onPointerMove: drag.onPointerMove,
      onPointerUp: drag.onPointerUp,
      onPointerCancel: drag.onPointerCancel,
      onLostPointerCapture: drag.onLostPointerCapture,
    },
  };
}
