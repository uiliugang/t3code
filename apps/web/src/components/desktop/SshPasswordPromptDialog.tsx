import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { DesktopSshPasswordPromptRequest } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { type M, msg, T, useGT, Var, useMessages } from "gt-react";
import { useId, useRef, useState, useSyncExternalStore } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNowSecond } from "../../hooks/useNowSecond";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SshCopyCommandButton } from "../settings/SshCopyCommandButton";
import {
  CLOUD_IDE_DEFAULT_PORT,
  CLOUD_IDE_TOKEN_LOOKUP_COMMAND,
} from "../settings/sshOnboarding.constants";

function describeSshTarget(request: DesktopSshPasswordPromptRequest): string {
  const base = request.username
    ? `${request.username}@${request.destination}`
    : request.destination;
  return request.port != null && request.port !== 22 ? `${base}:${request.port}` : base;
}

function formatRemainingSeconds(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function getPromptErrorMessage(error: unknown, m: M): string {
  const message = thrownErrorMessage(error, m) ?? m(msg("SSH verification prompt failed."));
  return message.includes("expired") || message.includes("no longer pending")
    ? m(msg("This SSH verification prompt expired. Try connecting again."))
    : message;
}

let promptQueue: readonly DesktopSshPasswordPromptRequest[] = [];
const promptQueueListeners = new Set<() => void>();

function setPromptQueue(next: readonly DesktopSshPasswordPromptRequest[]) {
  promptQueue = next;
  for (const listener of promptQueueListeners) listener();
}

/**
 * Queues the desktop's SSH password prompts for the life of the page, so a prompt
 * that arrives while no dialog is mounted still waits for one.
 */
export function startSshPasswordPromptQueue(): () => void {
  const bridge = window.desktopBridge;
  if (!bridge) return () => undefined;
  const stopPrompts = bridge.onSshPasswordPrompt((request) => {
    if (promptQueue.some((queued) => queued.requestId === request.requestId)) return;
    setPromptQueue([...promptQueue, request]);
  });
  const stopSettled = bridge.onSshPasswordPromptSettled(removeSshPasswordPrompt);
  return () => {
    stopPrompts();
    stopSettled();
  };
}

function subscribePromptQueue(listener: () => void): () => void {
  promptQueueListeners.add(listener);
  return () => {
    promptQueueListeners.delete(listener);
  };
}

const readPromptQueue = () => promptQueue;

function removeSshPasswordPrompt(requestId: string) {
  if (!promptQueue.some((request) => request.requestId === requestId)) return;
  setPromptQueue(promptQueue.filter((request) => request.requestId !== requestId));
}

export function SshPasswordPromptDialog() {
  const queue = useSyncExternalStore(subscribePromptQueue, readPromptQueue, readPromptQueue);
  const currentRequest = queue[0] ?? null;

  if (!currentRequest) {
    return null;
  }

  return <ActiveSshPasswordPrompt key={currentRequest.requestId} request={currentRequest} />;
}

function ActiveSshPasswordPrompt({
  request,
}: {
  readonly request: DesktopSshPasswordPromptRequest;
}) {
  const m = useMessages();
  const gt = useGT();
  const isCloudIdePort = request.port === CLOUD_IDE_DEFAULT_PORT;
  const canInstallPublicKey =
    request.canInstallPublicKey === true &&
    typeof window.desktopBridge?.installSshPublicKey === "function";
  const [password, setPassword] = useState("");
  const [installPublicKey, setInstallPublicKey] = useState(
    isCloudIdePort && request.canInstallPublicKey === true,
  );
  const [isResponding, setIsResponding] = useState(false);
  const [responseError, setResponseError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const isRespondingRef = useRef(false);
  const formId = useId();

  const expiresAtMs = Date.parse(request.expiresAt);
  const now = useNowSecond();
  const isExpired = useDeadlinePassed(Number.isFinite(expiresAtMs) ? expiresAtMs : null);
  const remainingMs = Number.isFinite(expiresAtMs)
    ? isExpired
      ? 0
      : Math.max(0, expiresAtMs - now)
    : null;
  const remainingSeconds = remainingMs === null ? null : Math.ceil(remainingMs / 1_000);
  const remainingLabel =
    remainingSeconds === null ? null : formatRemainingSeconds(remainingSeconds);
  const visibleResponseError = isExpired
    ? gt`This SSH verification prompt expired. Try connecting again.`
    : responseError;

  const respond = async (nextPassword: string | null) => {
    if (isRespondingRef.current) {
      return;
    }

    const requestId = request.requestId;
    if (nextPassword !== null && isExpired) {
      setResponseError(gt`This SSH verification prompt expired. Try connecting again.`);
      return;
    }

    isRespondingRef.current = true;
    setIsResponding(true);
    setResponseError(null);
    const result = await settlePromise(async () =>
      window.desktopBridge?.resolveSshPasswordPrompt(
        requestId,
        nextPassword,
        nextPassword !== null && canInstallPublicKey && installPublicKey
          ? { installPublicKey: true }
          : undefined,
      ),
    );
    if (AsyncResult.isSuccess(result) || nextPassword === null) {
      removeSshPasswordPrompt(requestId);
    } else {
      setResponseError(getPromptErrorMessage(Cause.squash(result.cause), m));
    }
    isRespondingRef.current = false;
    setIsResponding(false);
  };

  const dismissExpiredPrompt = () => {
    removeSshPasswordPrompt(request.requestId);
  };

  const cancelPrompt = () => {
    if (isExpired) {
      dismissExpiredPrompt();
      return;
    }
    void respond(null);
  };

  const target = describeSshTarget(request);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          cancelPrompt();
        }
      }}
    >
      <DialogPopup className="max-w-md" initialFocus={inputRef} showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            <T>SSH verification required</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Enter the password or verification code required by{" "}
              <code>
                <Var>{target}</Var>
              </code>
              . T3 Code passes your response to the local SSH process and keeps it in memory to
              reuse for this host. T3 Code does not write it to disk.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <form
            className="space-y-3"
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void respond(password);
            }}
          >
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm font-medium text-foreground">{request.prompt}</p>
                <div className="flex shrink-0 items-center gap-2">
                  {isCloudIdePort ? (
                    <SshCopyCommandButton
                      command={CLOUD_IDE_TOKEN_LOOKUP_COMMAND}
                      label={gt`Copy token command`}
                    />
                  ) : null}
                  {remainingLabel ? (
                    <span
                      className={
                        isExpired
                          ? "shrink-0 text-xs font-medium text-destructive tabular-nums"
                          : "shrink-0 text-xs text-muted-foreground tabular-nums"
                      }
                    >
                      {isExpired ? gt`Expired` : remainingLabel}
                    </span>
                  ) : null}
                </div>
              </div>
              <Input
                ref={inputRef}
                aria-label={gt`SSH password`}
                autoComplete="current-password"
                disabled={isResponding || isExpired}
                name="ssh-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            {canInstallPublicKey ? (
              <label className="flex cursor-pointer items-center gap-2.5 text-sm text-foreground">
                <Checkbox
                  checked={installPublicKey}
                  disabled={isResponding || isExpired}
                  onCheckedChange={(checked) => setInstallPublicKey(checked === true)}
                />
                <span>
                  <T>Install local SSH public key after sign-in for passwordless access</T>
                </span>
              </label>
            ) : null}
            {visibleResponseError ? (
              <p className="text-sm text-destructive">{visibleResponseError}</p>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>
                  SSH keys may replace a password, but your server can still require a verification
                  code.
                </T>
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button disabled={isResponding} type="button" variant="outline" onClick={cancelPrompt}>
            {isExpired ? gt`Dismiss` : gt`Cancel`}
          </Button>
          <Button disabled={isResponding || isExpired} form={formId} type="submit">
            <T>Continue</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
