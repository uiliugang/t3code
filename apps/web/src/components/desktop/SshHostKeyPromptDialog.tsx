import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { DesktopSshHostKeyPromptRequest } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { msg, T, useGT, useMessages } from "gt-react";
import { useRef, useState, useSyncExternalStore } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SshHostKeyVerificationPanel } from "../settings/SshHostKeyVerificationPanel";

let hostKeyPromptQueue: readonly DesktopSshHostKeyPromptRequest[] = [];
const hostKeyPromptListeners = new Set<() => void>();

function setHostKeyPromptQueue(next: readonly DesktopSshHostKeyPromptRequest[]) {
  hostKeyPromptQueue = next;
  for (const listener of hostKeyPromptListeners) listener();
}

function removeHostKeyPrompt(requestId: string) {
  if (!hostKeyPromptQueue.some((entry) => entry.requestId === requestId)) return;
  setHostKeyPromptQueue(hostKeyPromptQueue.filter((entry) => entry.requestId !== requestId));
}

export function startSshHostKeyPromptQueue(): () => void {
  const bridge = window.desktopBridge;
  if (!bridge?.onSshHostKeyPrompt || !bridge.onSshHostKeyPromptSettled) {
    return () => undefined;
  }
  const stopPrompts = bridge.onSshHostKeyPrompt((request) => {
    if (hostKeyPromptQueue.some((queued) => queued.requestId === request.requestId)) return;
    setHostKeyPromptQueue([...hostKeyPromptQueue, request]);
  });
  const stopSettled = bridge.onSshHostKeyPromptSettled(removeHostKeyPrompt);
  return () => {
    stopPrompts();
    stopSettled();
  };
}

function subscribeHostKeyPromptQueue(listener: () => void): () => void {
  hostKeyPromptListeners.add(listener);
  return () => {
    hostKeyPromptListeners.delete(listener);
  };
}

const readHostKeyPromptQueue = () => hostKeyPromptQueue;

export function SshHostKeyPromptDialog() {
  const queue = useSyncExternalStore(
    subscribeHostKeyPromptQueue,
    readHostKeyPromptQueue,
    readHostKeyPromptQueue,
  );
  const currentRequest = queue[0] ?? null;
  if (!currentRequest) return null;
  return <ActiveSshHostKeyPrompt key={currentRequest.requestId} request={currentRequest} />;
}

function ActiveSshHostKeyPrompt({ request }: { readonly request: DesktopSshHostKeyPromptRequest }) {
  const m = useMessages();
  const gt = useGT();
  const [isResponding, setIsResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isRespondingRef = useRef(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  const expiresAtMs = Date.parse(request.expiresAt);
  const isExpired = useDeadlinePassed(Number.isFinite(expiresAtMs) ? expiresAtMs : null);
  const isMismatch = request.status === "mismatch";

  const respond = async (accept: boolean) => {
    if (isRespondingRef.current) return;
    if (accept && isExpired) {
      setError(gt`This host key prompt expired. Try connecting again.`);
      return;
    }
    isRespondingRef.current = true;
    setIsResponding(true);
    setError(null);
    const result = await settlePromise(async () =>
      window.desktopBridge?.resolveSshHostKeyPrompt?.(request.requestId, accept),
    );
    if (AsyncResult.isSuccess(result) || !accept) {
      removeHostKeyPrompt(request.requestId);
    } else {
      setError(
        thrownErrorMessage(Cause.squash(result.cause), m) ??
          m(msg("Could not confirm the SSH host key.")),
      );
    }
    isRespondingRef.current = false;
    setIsResponding(false);
  };

  const cancel = () => {
    if (isExpired) {
      removeHostKeyPrompt(request.requestId);
      return;
    }
    void respond(false);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <DialogPopup
        className="max-w-lg"
        initialFocus={isMismatch ? cancelRef : undefined}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>
            {isMismatch ? <T>SSH host key changed</T> : <T>Verify SSH host key</T>}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <SshHostKeyVerificationPanel
            knownHostsPattern={request.knownHostsPattern}
            status={request.status}
            existingFingerprints={request.existingFingerprints}
            scannedFingerprints={request.scannedFingerprints}
            error={isExpired ? gt`This host key prompt expired. Try connecting again.` : error}
            showActions={false}
          />
        </DialogPanel>
        <DialogFooter>
          <Button
            ref={cancelRef}
            type="button"
            variant="outline"
            disabled={isResponding}
            onClick={cancel}
          >
            {isExpired ? gt`Dismiss` : gt`Cancel`}
          </Button>
          <Button
            type="button"
            variant={isMismatch ? "warning-outline" : "default"}
            disabled={isResponding || isExpired || request.scannedFingerprints.length === 0}
            onClick={() => void respond(true)}
          >
            {isMismatch ? gt`Replace key and continue` : gt`Trust and connect`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
