import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";

/**
 * Every Bot view draws one top bar of its own. On Electron that bar is the window's drag region,
 * so it uses the same paddings as ChatView's header instead of stacking under a page header.
 */
const BOT_TOPBAR_SURFACE_CLASS = cn(
  "shrink-0 items-center gap-2 bg-background",
  // A collapsed sidebar overlays the top-left corner on every shell, Electron included.
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
  isElectron
    ? "drag-region pl-3 pr-3 sm:pl-5 wco:pr-(--workspace-native-controls-inset)"
    : "pl-(--workspace-gutter-start) pr-3",
);

/** A fixed-height single-row top bar. */
export const BOT_TOPBAR_ROW_CLASS = cn(
  "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)]",
  BOT_TOPBAR_SURFACE_CLASS,
);

/** A top bar whose contents may wrap on narrow windows. */
export const BOT_TOPBAR_WRAP_CLASS = cn(
  "flex flex-wrap min-h-[var(--workspace-topbar-height)]",
  BOT_TOPBAR_SURFACE_CLASS,
);
