import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { mobilePreferencesAtom } from "../../state/preferences";
import {
  resolveThreadContextMenuLayout,
  type StoredThreadContextMenuLayout,
  type ThreadContextMenuLayout,
} from "./threadContextMenuLayout";

const EMPTY_STORED_LAYOUT: StoredThreadContextMenuLayout = {};

/** The thread context menu layout saved on this device, resolved against mobile's defaults. */
export function useThreadContextMenuLayout(): ThreadContextMenuLayout {
  const stored = useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadContextMenuLayout ?? EMPTY_STORED_LAYOUT)
      : EMPTY_STORED_LAYOUT,
  );
  return useMemo(() => resolveThreadContextMenuLayout(stored), [stored]);
}
