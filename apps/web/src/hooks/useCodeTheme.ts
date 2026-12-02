import { useSyncExternalStore } from "react";
import { DIFF_THEME_NAMES, resolveDiffThemeName } from "../lib/diffRendering";
import { subscribeToThemeSyntax } from "../themePalette";
import { getRenderedAppearance, subscribeRenderedAppearance } from "./useTheme";

function subscribeCodeTheme(listener: () => void): () => void {
  const unsubscribeAppearance = subscribeRenderedAppearance(listener);
  const unsubscribeSyntax = subscribeToThemeSyntax(listener);
  return () => {
    unsubscribeAppearance();
    unsubscribeSyntax();
  };
}

export function getRenderedCodeTheme() {
  return resolveDiffThemeName(
    getRenderedAppearance(),
    typeof document === "undefined" ? undefined : document.documentElement.dataset.themeId,
  );
}

function getServerCodeTheme() {
  return DIFF_THEME_NAMES.light;
}

export function useCodeTheme(appearance?: "light" | "dark") {
  const theme = useSyncExternalStore(subscribeCodeTheme, getRenderedCodeTheme, getServerCodeTheme);
  return appearance === undefined
    ? theme
    : resolveDiffThemeName(
        appearance,
        theme === DIFF_THEME_NAMES.jetbrainsLight || theme === DIFF_THEME_NAMES.jetbrainsDark
          ? "claude-desktop"
          : undefined,
      );
}
