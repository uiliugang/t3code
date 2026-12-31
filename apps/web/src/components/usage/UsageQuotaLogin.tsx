import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  HttpQuotaAccount,
  UsageLimitSourceSnapshot,
  UsageLimitLoginResult,
} from "@t3tools/contracts";
import { ensureLocalApi } from "../../localApi";
import { Input } from "../ui/input";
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

interface UsageQuotaLoginProps {
  environmentId: EnvironmentId;
  source: UsageLimitSourceSnapshot;
  account: HttpQuotaAccount;
}

export function UsageQuotaLogin(props: UsageQuotaLoginProps) {
  const key = JSON.stringify([props.environmentId, props.source.id, props.account.id]);
  return <AccountLogin key={key} {...props} />;
}

function AccountLogin({ environmentId, source, account }: UsageQuotaLoginProps) {
  const t = useUiTranslation();
  const allowed = useAtomValue(serverEnvironment.usageLimitLogin.permissionAtom(environmentId));
  const supported =
    useAtomValue(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      ?.usageLimitBrowserLogin === true;
  const mutate = useAtomCommand(serverEnvironment.usageLimitLogin, {
    reportFailure: false,
    reportDefect: false,
  });
  const [login, setLogin] = useState<UsageLimitLoginResult>(null);
  const [popups, setPopups] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef<UsageLimitLoginResult | "starting">(null);
  const cancel = () => {
    const current = active.current;
    active.current = null;
    if (current && current !== "starting") {
      void mutate({ environmentId, input: { action: "cancel", threadId: current.threadId } });
    }
  };
  const cancelOnUnmount = useEffectEvent(cancel);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release the server session when this account view closes or changes target.
  useEffect(() => () => cancelOnUnmount(), []);
  const close = () => {
    cancel();
    setLogin(null);
  };
  const start = async (url: string) => {
    if (!allowed || active.current) return;
    active.current = "starting";
    setBusy(true);
    setFailed(false);
    const result = await mutate({
      environmentId,
      input: {
        action: "start",
        sourceId: source.id,
        accountId: account.id,
        url,
        supportsCode: true,
      },
    });
    if (active.current !== "starting") {
      if (result._tag === "Success" && result.value)
        void mutate({
          environmentId,
          input: { action: "cancel", threadId: result.value.threadId },
        });
      return;
    }
    setBusy(false);
    if (result._tag !== "Success") {
      active.current = null;
      setFailed(true);
      return;
    }
    active.current = result.value;
    setPopups([]);
    setLogin(result.value);
  };
  const tabId = popups.at(-1) ?? (login && "tabId" in login ? login.tabId : undefined);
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
          {t("Could not start sign-in. Please try again.")}
        </p>
      ) : null}
      {login && "codeUrl" in login && allowed ? (
        <QuotaCodeLogin
          key={login.threadId}
          url={login.codeUrl}
          onClose={close}
          onSubmit={async (code) => {
            const result = await mutate({
              environmentId,
              input: { action: "submitCode", threadId: login.threadId, code },
            });
            if (result._tag !== "Success") return false;
            if (active.current !== login) return false;
            active.current = null;
            setLogin(null);
            return true;
          }}
        />
      ) : login && tabId ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) close();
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
                  else close();
                }}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                {t("Cancel")}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

function QuotaCodeLogin({
  url,
  onSubmit,
  onClose,
}: {
  url: string;
  onSubmit: (code: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useUiTranslation();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"open" | "submit" | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{t("Quota sign-in")}</DialogTitle>
          <DialogDescription>
            {t(
              "The server browser is unavailable. Sign in with Meituan SSO in your browser, then paste the authorization code here.",
            )}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!code.trim() || busy) return;
            setBusy(true);
            setError(null);
            setCode("");
            if (!(await onSubmit(code.trim()))) {
              setBusy(false);
              setError("submit");
            }
          }}
        >
          <div className="flex flex-col items-start gap-3 px-6">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError(null);
                void ensureLocalApi()
                  .shell.openExternal(url)
                  .catch(() => setError("open"));
              }}
            >
              {t("Open Meituan SSO")}
            </Button>
            <Input
              type="password"
              autoComplete="off"
              maxLength={4096}
              placeholder={t("Authorization code")}
              aria-label={t("Authorization code")}
              value={code}
              disabled={busy}
              onChange={(event) => {
                setCode(event.target.value);
                setError(null);
              }}
            />
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error === "open"
                  ? t("Could not open the sign-in page.")
                  : t("Could not verify the code. Try again or restart sign-in.")}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Cancel")}
            </Button>
            <Button type="submit" disabled={busy || !code.trim()}>
              {t("Complete sign-in")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
