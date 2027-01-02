import * as Schema from "effect/Schema";
import { useLocalStorage } from "./useLocalStorage";

export const PreviousThreadHighlightStyle = Schema.Literals(["glyph", "trail"]);
export type PreviousThreadHighlightStyle = typeof PreviousThreadHighlightStyle.Type;

const ENABLED_KEY = "t3code:previous-thread-highlight-enabled";
const STYLE_KEY = "t3code:previous-thread-highlight-style";

export function usePreviousThreadHighlightEnabled() {
  return useLocalStorage(ENABLED_KEY, false, Schema.Boolean);
}

export function usePreviousThreadHighlightStyle() {
  return useLocalStorage(STYLE_KEY, "glyph", PreviousThreadHighlightStyle);
}
