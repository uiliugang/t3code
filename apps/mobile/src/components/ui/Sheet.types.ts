import type { ReactNode } from "react";

export interface SheetProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly onRequestClose?: (close: () => void) => void;
  /** Blocks the close button and the swipe, such as while a submit is in flight. */
  readonly dismissDisabled?: boolean;
  readonly expanded?: boolean;
  /** A single detent keeps fixed footers in view when the native sheet lays out to its largest detent. */
  readonly halfHeight?: boolean;
}
