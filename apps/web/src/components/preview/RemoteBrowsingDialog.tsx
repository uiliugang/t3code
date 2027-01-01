import { useAtomValue } from "@effect/atom-react";
import {
  allowsPreviewTunnel,
  type DesktopPreviewBridge,
  type EnvironmentId,
} from "@t3tools/contracts";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { T, useGT } from "gt-react";
import { ArrowLeft, ArrowRight, GlobeLock, Plus, RotateCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn, randomUUID } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { usePreparedConnection } from "~/state/session";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { previewBridge } from "./previewBridge";
import { startRemoteBrowsing, type BrowsingProgress } from "./remoteBrowsingSession";

export function useRemoteBrowsing(
  environmentId: EnvironmentId,
  environment: EnvironmentPresentation | null,
) {
  const gt = useGT();
  const permitted = useAtomValue(previewEnvironment.remoteBrowsing.permissionAtom(environmentId));
  const localId = useAtomValue(localEnvironmentIdAtom);
  const [opened, setOpened] = useState<{
    id: EnvironmentId;
    name: string;
    ended?: "connection" | "disabled";
  } | null>(null);
  const config = environment?.serverConfig;
  const platform = window.desktopBridge?.getClientPlatform?.();
  const connection = usePreparedConnection(environmentId);
  const available =
    connection._tag === "Some" &&
    ((connection.value.transport === "noise" && !connection.value.httpAuthorization) ||
      (connection.value.httpAuthorization?._tag === "Dpop" &&
        connection.value.httpBaseUrl.startsWith("https://"))) &&
    permitted &&
    environmentId !== localId &&
    environment?.connection.phase === "connected" &&
    config?.environment.capabilities.remoteBrowsing &&
    config.settings.remoteBrowsingApprover &&
    allowsPreviewTunnel(config) &&
    (platform === "darwin" || platform === "linux") &&
    typeof previewBridge?.prepareRemoteBrowsing === "function" &&
    typeof previewBridge.endRemoteBrowsing === "function";
  if (opened && opened.id !== environmentId) setOpened(null);
  else if (opened && !available && !opened.ended) {
    setOpened({
      ...opened,
      ended: environment?.connection.phase === "connected" ? "disabled" : "connection",
    });
  }
  const name = environment?.label;
  return {
    menu:
      available && name
        ? {
            label: gt`New tab through ${{ name }}’s network`,
            open: () => setOpened({ id: environmentId, name }),
          }
        : undefined,
    dialog:
      opened?.id === environmentId && previewBridge ? (
        <RemoteBrowsingDialog
          key={environmentId}
          environmentId={environmentId}
          name={opened.name}
          ended={opened.ended}
          bridge={previewBridge}
          close={() => setOpened(null)}
        />
      ) : null,
  };
}

function RemoteBrowsingDialog({
  environmentId,
  name,
  ended,
  bridge,
  close,
}: {
  environmentId: EnvironmentId;
  name: string;
  ended: "connection" | "disabled" | undefined;
  bridge: Pick<DesktopPreviewBridge, "prepareRemoteBrowsing" | "endRemoteBrowsing">;
  close: () => void;
}) {
  const gt = useGT();
  const run = useStableCallback(
    useAtomCommand(previewEnvironment.remoteBrowsing, { reportFailure: false }),
  );
  const [currentProgress, setProgress] = useState<BrowsingProgress>({ phase: "requesting" });
  const session = useRef<ReturnType<typeof startRemoteBrowsing> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- this dialog owns one connection-bound grant and its temporary Electron partition
  useEffect(() => {
    if (ended) return;
    const current = startRemoteBrowsing({
      send: async (input) => {
        const result = await run({ environmentId, input });
        return result._tag === "Success" ? result.value : null;
      },
      prepare: (sessionId) => bridge.prepareRemoteBrowsing({ environmentId, sessionId }),
      release: (id) => bridge.endRemoteBrowsing(id),
      update: setProgress,
    });
    session.current = current;
    window.addEventListener("pagehide", current.stop);
    return () => {
      window.removeEventListener("pagehide", current.stop);
      session.current = null;
      current.stop();
    };
  }, [bridge, environmentId, run, ended]);
  const progress: BrowsingProgress = ended ? { phase: "ended", reason: ended } : currentProgress;
  const activity = useStableCallback(() => session.current?.markActivity());
  const active = progress.phase === "active";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      disablePointerDismissal
    >
      <DialogPopup
        showCloseButton={false}
        bottomStickOnMobile={false}
        className={active ? "h-[90dvh] max-w-[96vw] overflow-hidden" : undefined}
      >
        <div className="flex items-center gap-2 px-4 py-3">
          <GlobeLock className="size-4 shrink-0 text-muted-foreground" />
          <DialogTitle className="min-w-0 flex-1">
            <span className="block truncate" data-privacy="project">
              {active ? gt`Browsing via ${{ name }}` : gt`Browse through ${{ name }}’s network`}
            </span>
          </DialogTitle>
          <Button size="sm" variant={active ? "destructive-outline" : "outline"} onClick={close}>
            {active ? (
              <T>End session</T>
            ) : progress.phase === "ended" ? (
              <T>Close</T>
            ) : (
              <T>Cancel</T>
            )}
          </Button>
        </div>
        {active ? (
          <RemoteTabs partition={progress.partition} close={close} activity={activity} />
        ) : (
          <div className="space-y-3 px-5 pt-1 pb-5" role="status">
            <DialogDescription>
              {progress.phase === "requesting" ? (
                <T>Requesting approval…</T>
              ) : progress.phase === "preparing" ? (
                <T>Setting up the secure connection…</T>
              ) : progress.phase === "pending" ? (
                <T>
                  Match this code on the paired phone. Approval covers public and internal sites in
                  all tabs until you close this window or the session ends.
                </T>
              ) : (
                <EndReason reason={progress.reason} />
              )}
            </DialogDescription>
            {progress.phase === "pending" ? (
              <div
                data-privacy="message"
                className="text-center font-mono text-2xl tracking-widest"
              >
                {progress.code}
              </div>
            ) : null}
          </div>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function EndReason({
  reason,
}: {
  reason: Extract<BrowsingProgress, { phase: "ended" }>["reason"];
}) {
  switch (reason) {
    case "busy":
      return <T>Another session is open or the host is busy. Try again later.</T>;
    case "disabled":
      return <T>Remote browsing is off on this machine.</T>;
    case "forbidden":
      return <T>This device cannot request remote browsing.</T>;
    case "expired":
      return <T>The request was declined, the session ended, or access expired.</T>;
    case "connection":
      return <T>Lost the connection. Start a new session to try again.</T>;
    case "tunnel":
      return (
        <T>Could not establish a secure browser connection. No direct connection was attempted.</T>
      );
  }
}

function newTab() {
  return { id: randomUUID(), title: "" };
}

function RemoteTabs({
  partition,
  close,
  activity,
}: {
  partition: string;
  close: () => void;
  activity: () => void;
}) {
  const gt = useGT();
  const [tabs, setTabs] = useState(() => [newTab()]);
  const [selected, setSelected] = useState(tabs[0]!.id);
  function add() {
    const tab = newTab();
    setTabs([...tabs, tab]);
    setSelected(tab.id);
  }
  function remove(id: string) {
    if (tabs.length === 1) return close();
    const remaining = tabs.filter((tab) => tab.id !== id);
    if (selected === id) setSelected(remaining[0]!.id);
    setTabs(remaining);
  }
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onPointerDownCapture={(e) => {
        if (e.isTrusted) activity();
      }}
      onKeyDownCapture={(e) => {
        if (e.isTrusted) activity();
      }}
    >
      <div className="flex items-center gap-1 border-y px-2 py-1">
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              ref={
                selected === tab.id
                  ? (node) => node?.scrollIntoView({ block: "nearest", inline: "nearest" })
                  : undefined
              }
              className={cn(
                "flex w-40 shrink-0 items-center rounded-md pe-1",
                selected === tab.id && "bg-accent",
              )}
            >
              <button
                type="button"
                aria-pressed={selected === tab.id}
                onClick={() => setSelected(tab.id)}
                data-privacy="title"
                className="min-w-0 flex-1 truncate px-2 py-1.5 text-start text-xs"
              >
                {tab.title || gt`New tab`}
              </button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Close tab`}
                onClick={() => remove(tab.id)}
              >
                <X />
              </Button>
            </div>
          ))}
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`New tab in this session`}
          onClick={add}
        >
          <Plus />
        </Button>
      </div>
      {tabs.map((tab) => (
        <RemoteTab
          key={tab.id}
          partition={partition}
          selected={selected === tab.id}
          activity={activity}
          setTitle={(title) =>
            setTabs((previous) =>
              previous.map((item) => (item.id === tab.id ? { ...item, title } : item)),
            )
          }
        />
      ))}
    </div>
  );
}

interface Guest extends HTMLElement {
  goBack(): void;
  goForward(): void;
  reload(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  loadURL(url: string): Promise<void>;
}

function RemoteTab({
  partition,
  selected,
  activity,
  setTitle,
}: {
  partition: string;
  selected: boolean;
  activity: () => void;
  setTitle: (title: string) => void;
}) {
  const gt = useGT();
  const guest = useRef<Guest | null>(null);
  const [initialUrl, setInitialUrl] = useState("");
  const [url, setUrl] = useState("");
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<"address" | "load" | null>(null);
  const [history, setHistory] = useState({ back: false, forward: false });
  const updateTitle = useStableCallback(setTitle);
  const attach = useStableCallback((element: HTMLElement | null) => {
    if (!element) return;
    const node = element as Guest;
    guest.current = node;
    const events = new AbortController();
    const options = { signal: events.signal };
    function navigated(event: Event) {
      const { url, isMainFrame } = event as Event & { url: string; isMainFrame?: boolean };
      if (isMainFrame === false || !/^https?:\/\//i.test(url)) return;
      setUrl(url);
      setError(null);
      updateTitle(new URL(url).host);
      setHistory({ back: node.canGoBack(), forward: node.canGoForward() });
    }
    node.addEventListener("did-navigate", navigated, options);
    node.addEventListener("did-navigate-in-page", navigated, options);
    node.addEventListener(
      "did-fail-load",
      (event) => {
        const { isMainFrame, errorCode } = event as Event & {
          isMainFrame: boolean;
          errorCode: number;
        };
        if (isMainFrame && errorCode !== -3) setError("load");
      },
      options,
    );
    node.addEventListener(
      "ipc-message",
      (event) => {
        if ((event as Event & { channel?: string }).channel === "preview:remote-activity")
          activity();
      },
      options,
    );
    return () => {
      events.abort();
      guest.current = null;
    };
  });
  const navigate = () => {
    let next;
    try {
      next = normalizePreviewUrl(draft ?? url);
    } catch {
      setError("address");
      return;
    }
    setDraft(null);
    setUrl(next);
    setError(null);
    if (!initialUrl) setInitialUrl(next);
    else void guest.current?.loadURL(next).catch(() => undefined);
  };
  return (
    <div className={selected ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
      <form
        className="flex items-center gap-1 px-2 py-2"
        onSubmit={(event) => {
          event.preventDefault();
          navigate();
        }}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={!history.back}
          onClick={() => guest.current?.goBack()}
          aria-label={gt`Back`}
        >
          <ArrowLeft />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={!history.forward}
          onClick={() => guest.current?.goForward()}
          aria-label={gt`Forward`}
        >
          <ArrowRight />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={!url}
          onClick={() => guest.current?.reload()}
          aria-label={gt`Refresh`}
        >
          <RotateCw />
        </Button>
        <Input
          size="sm"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          value={draft ?? url}
          placeholder={gt`Enter a website address`}
          aria-label={gt`Website address`}
          onFocus={(event) => event.target.select()}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button type="submit" size="sm" variant="outline">
          <T>Go</T>
        </Button>
      </form>
      {error ? (
        <div role="alert" className="px-4 pb-2 text-xs text-destructive">
          {error === "address" ? (
            <T>Enter an HTTP or HTTPS address.</T>
          ) : (
            <T>Could not load this page through the remote network.</T>
          )}
        </div>
      ) : null}
      {!url ? (
        <div className="grid flex-1 place-content-center px-6 text-center text-sm text-muted-foreground">
          <T>
            Enter an address to start browsing. Sign in to sites again here. Closing the last tab
            ends this session.
          </T>
        </div>
      ) : null}
      {initialUrl ? (
        <webview
          ref={attach}
          partition={partition}
          webpreferences="contextIsolation=true,sandbox=true,nodeIntegration=false"
          src={initialUrl}
          className="flex min-h-0 flex-1 bg-white"
        />
      ) : null}
    </div>
  );
}
