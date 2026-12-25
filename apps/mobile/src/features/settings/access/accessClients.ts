import { useAtomValue } from "@effect/atom-react";
import {
  type AccessClientRow,
  buildAccessClientRows,
  createAccessEnvironmentsAtom,
  hasOpenAccessLinks,
} from "@t3tools/client-runtime/access-matrix";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { forgetEndedPairingLinks } from "@t3tools/client-runtime/created-pairing-links";
import type { EnvironmentId } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react-native";
import { useEffect } from "react";

import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { useNowMinuteMs } from "../../../lib/clock";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { environmentPresentations } from "../../../state/presentation";
import { environmentSession } from "../../../state/session";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

export const CLIENT_ICONS: Record<AccessClientRow["deviceType"], AppSymbolName> = {
  desktop: "desktopcomputer",
  mobile: "iphone",
  tablet: "iphone",
  bot: "terminal",
  unknown: "globe",
};

export const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
});

/** The environments the Settings filter shows, or `everywhere`, without client-matrix timers. */
export function useFilteredAccessEnvironments(everywhere = false) {
  const { selectedIds } = useSettingsEnvironmentFilter();
  const all = useAtomValue(accessEnvironmentsAtom);
  return everywhere || selectedIds === null
    ? all
    : all.filter(({ environmentId }) => selectedIds.has(environmentId));
}

/** The clients of the environments the Settings filter shows, or of `everywhere`, as one list. */
export function useAccessClients(everywhere = false) {
  const messages = useMessages();
  const environments = useFilteredAccessEnvironments(everywhere);
  const deviceKey = useAtomValue(authEnvironment.deviceKeyAtom);
  const minuteMs = useNowMinuteMs();
  const linksOpen = hasOpenAccessLinks(environments);
  const secondMs = useVisibleSecondClock(linksOpen);
  const nowMs = linksOpen ? secondMs : minuteMs;
  useForgetEndedPairingLinks(nowMs);
  return {
    environments,
    deviceKey,
    nowMs,
    rows: buildAccessClientRows(environments, deviceKey, nowMs, messages),
  };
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

export const refreshAccess = (environmentId: EnvironmentId) =>
  appAtomRegistry.refresh(authEnvironment.accessChanges({ environmentId, input: null }));
