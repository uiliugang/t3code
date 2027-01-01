import { AsyncResult, Atom } from "effect/reactivity";

import type { Preferences } from "../persistence/mobile-preferences";
import { mobilePreferencesAtom } from "./preferences";

const preference = <A>(read: (preferences: Preferences) => A) =>
  Atom.make((get) => {
    const result = get(mobilePreferencesAtom);
    return read(AsyncResult.isSuccess(result) ? result.value : {});
  });

export const diffIgnoreWhitespaceAtom = preference((prefs) => prefs.diffIgnoreWhitespace === true);
export const diffFilesCollapsedAtom = preference((prefs) => prefs.diffFilesCollapsed === true);
export const diffColorSchemeAtom = preference((prefs) => prefs.diffColorScheme ?? "red-green");
