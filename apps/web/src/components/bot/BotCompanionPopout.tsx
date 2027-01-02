import { useMessages } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { APP_DISPLAY_NAME } from "~/branding";
import { DEFAULT_BOT_NAME_MSG } from "../../lib/bot";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { registerMenuAction } from "../../shortcuts/dispatcher";
import {
  makeNodesWithThisDocument,
  mirrorDocumentStyles,
  trackWindowButtons,
} from "../../threadPopoutStore";
import { PortalContainerContext } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { BotAmbientPanelContent } from "./BotAmbientSheet";
import { closeBotAmbientSheet, toggleBotAmbientSheet } from "./botAmbientStore";
import { pruneExpiredBotQuickInvokeDrafts } from "./botQuickInvokeDraftStore";

const BOT_COMPANION_POPOUT_NAME = "t3-bot-companion";

interface BotCompanionPopoutState {
  readonly window: Window;
  readonly root: HTMLElement;
  readonly popups: HTMLElement;
  readonly cleanup: () => void;
}

let activePopout: BotCompanionPopoutState | null = null;
let openingPopout = false;
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): BotCompanionPopoutState | null {
  return activePopout;
}

function closeBotCompanionPopout(): void {
  const current = activePopout;
  if (current === null) return;
  activePopout = null;
  current.cleanup();
  if (!current.window.closed) {
    current.window.close();
  }
  emitChange();
}

function handleToggleBotPanelAction(): void {
  const current = activePopout;
  if (current !== null && !current.window.closed) {
    closeBotAmbientSheet();
    if (current.window.document.hasFocus()) {
      closeBotCompanionPopout();
    } else {
      void window.desktopBridge?.revealThreadPopout(BOT_COMPANION_POPOUT_NAME);
      current.window.focus();
    }
    return;
  }
  toggleBotAmbientSheet();
}

export async function openBotCompanionPopout(): Promise<boolean> {
  pruneExpiredBotQuickInvokeDrafts();
  if (activePopout !== null && !activePopout.window.closed) {
    void window.desktopBridge?.revealThreadPopout(BOT_COMPANION_POPOUT_NAME);
    activePopout.window.focus();
    closeBotAmbientSheet();
    return true;
  }
  if (openingPopout || typeof window === "undefined") return false;
  openingPopout = true;
  try {
    await window.desktopBridge?.allowThreadPopout(BOT_COMPANION_POPOUT_NAME);
    const child = window.open(
      "about:blank",
      BOT_COMPANION_POPOUT_NAME,
      "popup,width=420,height=680",
    );
    if (child === null) return false;
    makeNodesWithThisDocument(child.document);
    const stopMirroringDocument = mirrorDocumentStyles(child.document);
    const stopTrackingWindowButtons = trackWindowButtons(child.document, BOT_COMPANION_POPOUT_NAME);

    child.document.body.className =
      "m-0 h-screen w-screen overflow-hidden bg-popover text-popover-foreground antialiased";
    const root = document.createElement("div");
    root.id = "t3-bot-companion-root";
    root.className = "flex h-full w-full flex-col overflow-hidden";
    const popups = document.createElement("div");
    popups.id = "t3-bot-companion-popups";
    child.document.body.replaceChildren(root, popups);

    const onPageHide = () => {
      if (activePopout?.window === child) {
        closeBotCompanionPopout();
      }
    };
    const onBeforeUnloadMain = () => {
      if (!child.closed) child.close();
    };
    child.addEventListener("pagehide", onPageHide, { once: true });
    window.addEventListener("beforeunload", onBeforeUnloadMain, { once: true });

    activePopout = {
      window: child,
      root,
      popups,
      cleanup: () => {
        stopMirroringDocument();
        stopTrackingWindowButtons();
        child.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("beforeunload", onBeforeUnloadMain);
      },
    };
    closeBotAmbientSheet();
    emitChange();
    return true;
  } finally {
    openingPopout = false;
  }
}

/**
 * Hosts the optional always-on-top Desktop Bot Companion pop-out window and binds Electron's
 * global shortcut / Window menu `toggle-bot-panel` action. Zero subscriptions while closed.
 */
export function BotCompanionPopoutHost() {
  const m = useMessages();
  const popout = useSyncExternalStore(subscribe, getSnapshot, () => null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron's Window menu & OS global shortcut action
  useEffect(() => registerMenuAction("toggle-bot-panel", handleToggleBotPanelAction), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the companion pop-out window when the app shell unmounts
  useEffect(() => closeBotCompanionPopout, []);

  if (popout === null || popout.window.closed) return null;

  return createPortal(
    <>
      <title>{`${APP_DISPLAY_NAME} · ${m(DEFAULT_BOT_NAME_MSG)}`}</title>
      <OwnerWindowContext value={popout.window}>
        <PortalContainerContext value={popout.popups}>
          <SharedTooltipProvider>
            <BotAmbientPanelContent mode="companion" onClose={closeBotCompanionPopout} />
          </SharedTooltipProvider>
        </PortalContainerContext>
      </OwnerWindowContext>
    </>,
    popout.root,
  );
}
