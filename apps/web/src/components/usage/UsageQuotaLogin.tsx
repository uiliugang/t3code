import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  HttpQuotaAccount,
  UsageLimitSourceSnapshot,
  UsageLimitLoginResult,
} from "@t3tools/contracts";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
  DialogDescription,
} from "../ui/dialog";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { ServerBrowserSurface } from "../../browser/ServerBrowserSurface";

export function UsageQuotaLogin({
  environmentId,
  source,
  account,
}: {
  environmentId: EnvironmentId;
  source: UsageLimitSourceSnapshot;
  account: HttpQuotaAccount;
}) {
  const t = useUiTranslation();
  const allowed = useAtomValue(serverEnvironment.usageLimitLogin.permissionAtom(environmentId));
  const supported =
    useAtomValue(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      ?.usageLimitBrowserLogin === true;
  const mutate = useAtomCommand(serverEnvironment.usageLimitLogin);
  const [login, setLogin] = useState<UsageLimitLoginResult>(null);
  const [popups, setPopups] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const threadId = login?.threadId;
  const targetKey = `${environmentId}:${source.id}:${account.id}`;
  const viewRef = useRef({ targetKey, mounted: true });
  const cancelledThreadIds = useRef(new Set<string>());
  const cancelLogin = useEffectEvent((targetEnvironmentId: EnvironmentId, id: string) => {
    if (cancelledThreadIds.current.has(id)) return;
    cancelledThreadIds.current.add(id);
    void mutate({ environmentId: targetEnvironmentId, input: { action: "cancel", threadId: id } });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track which account view still owns a server sign-in, and cancel it when that view or target closes.
  useEffect(() => {
    viewRef.current = { targetKey, mounted: true };
    return () => {
      viewRef.current = { targetKey, mounted: false };
      if (threadId) cancelLogin(environmentId, threadId);
    };
  }, [environmentId, targetKey, threadId]);
  const start = async (url: string) => {
    if (!allowed || busy) return;
    const request = { environmentId, targetKey };
    setBusy(true);
    setFailed(false);
    const result = await mutate({
      environmentId,
      input: { action: "start", sourceId: source.id, accountId: account.id, url },
    });
    const view = viewRef.current;
    if (!view.mounted) {
      // The view is gone, so its server session must not outlive it; a late result cannot be adopted.
      if (result._tag === "Success" && result.value)
        cancelLogin(request.environmentId, result.value.threadId);
      return;
    }
    setBusy(false);
    if (result._tag !== "Success") {
      if (view.targetKey === request.targetKey) setFailed(true);
      return;
    }
    if (view.targetKey !== request.targetKey) {
      // The view moved to another environment, source, or account while the start was pending.
      if (result.value) cancelLogin(request.environmentId, result.value.threadId);
      return;
    }
    setPopups([]);
    setLogin(result.value);
  };
  const tabId = popups.at(-1) ?? login?.tabId;
  const needsAuth = account.status === "needs_auth" || account.error?.code === "auth_required";
  return (
    <>
      {supported && needsAuth ? (
        <div className="flex flex-wrap gap-2">
          {source.loginUrls?.map((url) => (
            <Button
              key={url}
              variant="outline"
              size="sm"
              disabled={!allowed || busy}
              onClick={() => void start(url)}
            >
              {t("Sign in to {host}", { host: new URL(url).host })}
            </Button>
          ))}
        </div>
      ) : null}
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          {t("Could not start sign-in. Close any existing login window and try again.")}
        </p>
      ) : null}
      {login && tabId ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setLogin(null);
          }}
        >
          <DialogPopup className="w-[min(94vw,72rem)] max-w-none" showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{t("Quota sign-in")}</DialogTitle>
              <DialogDescription>
                {t(
                  "Limits refresh automatically after sign-in. This window closes when usage is available.",
                )}
              </DialogDescription>
            </DialogHeader>
            <div className="h-[min(62dvh,45rem)] min-h-48 overflow-hidden border-y">
              <ServerBrowserSurface
                key={tabId}
                visible
                environmentId={environmentId}
                threadId={login.threadId}
                tabId={tabId}
                onPopup={(id) => setPopups((current) => [...current, id])}
                onGone={() => {
                  if (popups.length) setPopups((current) => current.slice(0, -1));
                  else setLogin(null);
                }}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setLogin(null)}>
                {t("Cancel")}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
