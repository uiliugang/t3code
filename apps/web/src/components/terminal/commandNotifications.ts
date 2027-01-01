import type { AnyRouter } from "@tanstack/react-router";
import {
  AuthTerminalReadScope,
  type EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { terminalNumber } from "@t3tools/shared/terminalLabels";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { getMessages, msg } from "gt-react";
import { getClientSettings } from "~/hooks/useSettings";
import { resolveThreadNavigationRouteNow } from "~/lib/botThreadRoute";
import { focusTerminal } from "~/lib/terminalFocus";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { environmentSession, sessionHasScope } from "~/state/session";
import { terminalEnvironment } from "~/state/terminal";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "~/terminalUiStateStore";
import { isThreadPopoutFocused, revealThreadPopout } from "~/threadPopoutStore";
import { CommandNotificationLedger } from "./commandNotificationLedger";

function enabled() {
  const settings = getClientSettings();
  return (
    settings.terminalCommandBlocksSince > 0 &&
    settings.terminalCommandNotifications &&
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  );
}

function panelFor(ref: ScopedThreadRef) {
  return selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
}

function foreground(ref: ScopedThreadRef, terminalId: string, active: Partial<ScopedThreadRef>) {
  if (
    !isThreadPopoutFocused(ref) &&
    !(
      document.hasFocus() &&
      document.visibilityState === "visible" &&
      active.environmentId === ref.environmentId &&
      active.threadId === ref.threadId
    )
  )
    return false;
  const panel = panelFor(ref);
  const surface = panel.surfaces.find((item) => item.id === panel.activeSurfaceId);
  if (panel.isOpen && surface?.kind === "terminal" && surface.terminalIds.includes(terminalId))
    return true;
  const drawer = selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    ref,
  );
  return (
    drawer.terminalOpen &&
    drawer.terminalGroups.some(
      (group) =>
        group.id === drawer.activeTerminalGroupId && group.terminalIds.includes(terminalId),
    )
  );
}

function reveal(router: AnyRouter, ref: ScopedThreadRef, terminalId: string) {
  const surface = panelFor(ref).surfaces.find(
    (item) => item.kind === "terminal" && item.terminalIds.includes(terminalId),
  );
  if (surface) {
    const panel = useRightPanelStore.getState();
    panel.activateSurface(ref, surface.id);
    panel.activateTerminal(ref, surface.id, terminalId);
  } else {
    useTerminalUiStateStore
      .getState()
      .ensureTerminal(ref, terminalId, { active: true, open: true });
  }
  if (!revealThreadPopout(ref)) {
    window.focus();
    void router.navigate(resolveThreadNavigationRouteNow(ref, null));
  }
  focusTerminal(ref, terminalId);
}

export function commandNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  active: () => Partial<ScopedThreadRef>,
) {
  const stops = new Map<EnvironmentId, () => void>();
  const ledger = new CommandNotificationLedger();
  const watch = (environmentId: EnvironmentId) => {
    const session = environmentSession.sessionStateAtom(environmentId);
    const allowed = () =>
      enabled() && sessionHasScope(registry.get(session), AuthTerminalReadScope);
    let stop: (() => void) | undefined;
    let epoch = 0;
    const sync = () => {
      if (!allowed()) {
        epoch += 1;
        stop?.();
        stop = undefined;
        return;
      }
      if (stop) return;
      const watchEpoch = ++epoch;
      const feed = terminalEnvironment.metadata({ environmentId, input: null });
      let previous: Map<string, string | undefined> | undefined;
      const update = () => {
        const state = registry.get(feed);
        if (!AsyncResult.isSuccess(state) || !allowed()) return;
        const next = new Map<string, string | undefined>();
        for (const terminal of state.value) {
          const { terminalId, lastLongCommand: result } = terminal;
          const key = JSON.stringify([terminal.threadId, terminalId]);
          next.set(key, result?.id);
          if (!result?.startedAt || !previous?.has(key) || previous.get(key) === result.id)
            continue;
          const since = getClientSettings().terminalCommandBlocksSince;
          if (result.startedAt < since) continue;
          const ref = { environmentId, threadId: ThreadId.make(terminal.threadId) };
          if (foreground(ref, terminalId, active())) continue;
          const dedupKey = JSON.stringify([
            environmentId,
            terminal.threadId,
            terminalId,
            since,
            result.id,
          ]);
          if (ledger.has(dedupKey)) continue;
          void getMessages()
            .then((m) => {
              if (
                !stop ||
                watchEpoch !== epoch ||
                !allowed() ||
                since !== getClientSettings().terminalCommandBlocksSince ||
                foreground(ref, terminalId, active()) ||
                !ledger.claim(dedupKey)
              )
                return;
              const number = terminalNumber(terminalId);
              const title = number ? m(msg`Terminal ${{ number }}`) : m(msg("Terminal"));
              const notification = new Notification(title, {
                body: result.succeeded ? m(msg("Command succeeded")) : m(msg("Command failed")),
                silent: true,
              });
              notification.onclick = () => {
                notification.close();
                if (stop && watchEpoch === epoch && allowed() && previous?.get(key) === result.id)
                  reveal(router, ref, terminalId);
              };
            })
            .catch(() => undefined);
        }
        previous = next;
      };
      stop = registry.subscribe(feed, update, { immediate: true });
    };
    const unsubscribe = registry.subscribe(session, sync, { immediate: true });
    return () => {
      unsubscribe();
      stop?.();
      stop = undefined;
    };
  };
  return (environments: readonly EnvironmentId[]) => {
    const ids = new Set(enabled() ? environments : []);
    for (const [id, stop] of stops) {
      if (!ids.has(id)) {
        stop();
        stops.delete(id);
      }
    }
    for (const id of ids) if (!stops.has(id)) stops.set(id, watch(id));
  };
}
