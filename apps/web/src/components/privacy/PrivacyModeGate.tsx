import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";

import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { PrivacyModeShell } from "./PrivacyModeShell";

/**
 * Reads the same authorized, tag-filtered thread list as the sidebar. A thread
 * that is hidden, archived, offline or unlisted therefore never reaches the
 * privacy view even if its URL is the current one.
 */
export function PrivacyModeGate() {
  const router = useRouter();
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const { shownTarget } = useShownThreadRouteTarget();
  const currentThreadRef: ScopedThreadRef | null =
    shownTarget?.kind === "server" ? shownTarget.threadRef : null;

  return (
    <PrivacyModeShell
      currentThreadRef={currentThreadRef}
      onExit={() => setPrivacyModeEnabled(false)}
      onSelectThread={(ref) => {
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
        });
      }}
      threads={threads}
    />
  );
}
