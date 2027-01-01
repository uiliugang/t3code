import { useAtomValue } from "@effect/atom-react";

import { diffColorSchemeAtom } from "../../state/diff-preferences";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

// Native views disagree on alpha-byte order, so use opaque colors.
export const BLUE_ORANGE = {
  light: {
    addBackground: "#e4eefe",
    deleteBackground: "#ffede0",
    addBar: "#155dfc",
    deleteBar: "#f54900",
    addText: "#155dfc",
    deleteText: "#c33c00",
  },
  dark: {
    addBackground: "#122a47",
    deleteBackground: "#3d2510",
    addBar: "#51a2ff",
    deleteBar: "#ff8904",
    addText: "#51a2ff",
    deleteText: "#ff8904",
  },
} as const;

export function useDiffColorOverrides() {
  const { themeAppearance } = useAppearancePreferences();
  return useAtomValue(diffColorSchemeAtom) === "blue-orange" ? BLUE_ORANGE[themeAppearance] : null;
}
