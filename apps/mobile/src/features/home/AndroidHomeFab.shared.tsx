import type { ReactNode } from "react";

export function AndroidHomeFabLayout(props: {
  readonly onStartNewTask: () => void;
  readonly children?: ReactNode;
  readonly sidebar?: boolean;
  readonly paneWidth?: number;
  readonly disabled?: boolean;
  readonly reserveSafeAreaBottom?: boolean;
}) {
  return <>{props.children}</>;
}

/**
 * The filter button stacks on the New thread FAB from this same origin so the two
 * cannot drift apart. In dp rather than a rem class so Material's 16dp margin does
 * not grow with the app's text size.
 */
export function androidHomeFabPosition(safeAreaBottom: number, sidebar: boolean | undefined) {
  return {
    right: 16,
    bottom: sidebar ? Math.max(safeAreaBottom, 12) + 6 : safeAreaBottom + 16,
  };
}

export function androidHomeFabBottomClearance(input: {
  readonly floatingTabsEnabled: boolean;
  readonly showFab: boolean;
  readonly safeAreaBottom: number;
  readonly fabBottom: number;
  readonly fabSize: number;
  readonly floatingTabsBottom: number;
  readonly floatingTabsEdge: number;
}): number {
  return input.floatingTabsEnabled
    ? input.safeAreaBottom + input.floatingTabsBottom + input.floatingTabsEdge + input.fabSize
    : input.showFab
      ? input.fabBottom + input.fabSize + 16
      : Math.max(input.safeAreaBottom, 16);
}

/** `WorkspaceTabsContext` starts with `bottomClearance: 0`; never let `0` suppress FAB clearance. */
export function resolveHomeListBottomClearance(
  workspaceBottomClearance: number | undefined,
  fallbackBottomClearance: number,
): number {
  return workspaceBottomClearance !== undefined && workspaceBottomClearance > 0
    ? workspaceBottomClearance
    : fallbackBottomClearance;
}
