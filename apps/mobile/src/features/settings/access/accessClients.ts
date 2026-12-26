import { useAtomValue } from "@effect/atom-react";
import { createAccessEnvironmentsAtom } from "@t3tools/client-runtime/access-matrix";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { forgetEndedPairingLinks } from "@t3tools/client-runtime/created-pairing-links";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect } from "react";

import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { environmentPresentations } from "../../../state/presentation";
import { environmentSession } from "../../../state/session";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

export const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
});

/** The environments the Settings filter shows, without client-matrix timers. */
export function useFilteredAccessEnvironments() {
  const { selectedIds } = useSettingsEnvironmentFilter();
  const all = useAtomValue(accessEnvironmentsAtom);
  return selectedIds === null
    ? all
    : all.filter(({ environmentId }) => selectedIds.has(environmentId));
}

/** Drops the codes of links made here that were used, revoked or have expired. */
export function useForgetEndedPairingLinks(nowMs: number) {
  const environments = useAtomValue(accessEnvironmentsAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server ends a link, and its code must then leave memory
  useEffect(() => {
    forgetEndedPairingLinks(appAtomRegistry, (environmentId) => {
      const readable = environments.some(
        (environment) =>
          environment.environmentId === environmentId && environment.read === "ready",
      );
      const event = readable
        ? AsyncResult.getOrElse(
            appAtomRegistry.get(authEnvironment.accessChanges({ environmentId, input: null })),
            () => null,
          )
        : null;
      return {
        snapshot: event?.type === "snapshot" ? event.payload : null,
        serverNowMs: toServerClock(environmentId, nowMs),
      };
    });
  }, [environments, nowMs]);
}
