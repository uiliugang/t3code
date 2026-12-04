import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";

import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { PrivacyModeShell } from "./PrivacyModeShell";

/** Same authorized, tag-filtered list as the sidebar: hidden, archived and unlisted threads never
 * reach it. Cached offline environments stay listed; only titles and live content are replaced,
 * under the app's regular connection status rules. */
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
