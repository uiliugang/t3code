import type { ReactNode } from "react";

import type { AppBarConfirm } from "./AppBar.types";

/** A second screen pushed inside a Sheet, with its own title and back button. */
export interface SheetPage {
  readonly title: string;
  readonly children: ReactNode;
  readonly onBack: () => void;
}

export interface SheetProps {
  readonly title: string;
  readonly children: ReactNode;
  /** Runs once the sheet has finished leaving. iOS drops a sheet presented any sooner. */
  readonly onClose: () => void;
  /** Set to false to close it from code; unmounting it instead skips the wait for `onClose`. */
  readonly open?: boolean;
  /** Runs once the sheet is on screen. */
  readonly onShown?: (() => void) | undefined;
  readonly onRequestClose?: (close: () => void) => void;
  /** Blocks the close button and the swipe, such as while a submit is in flight. */
  readonly dismissDisabled?: boolean;
  readonly expanded?: boolean;
  /** Opens at full height, for a long form. */
  readonly fullHeight?: boolean;
  /** A single detent keeps fixed footers in view when the native sheet lays out to its largest detent. */
  readonly halfHeight?: boolean;
  /** The trailing action of a form, such as Save. The close button then leads and cancels. */
  readonly confirm?: AppBarConfirm;
  readonly page?: SheetPage | undefined;
}
