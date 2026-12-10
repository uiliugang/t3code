import type {
  PreviewHandoffKind,
  PreviewSessionSnapshot,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import { useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

const HANDOFF_LABELS: Readonly<Record<PreviewHandoffKind, string | Msg>> = {
  login: msg({ context: "browser handoff reason" })`Sign-in required`,
  captcha: msg({ context: "browser handoff reason" })`Verification required`,
  approval: msg({ context: "browser handoff reason" })`Confirmation required`,
  other: msg({ context: "browser handoff reason" })`Action required`,
};

export function PreviewHandoffBanner({
  threadRef,
  snapshot,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly snapshot: PreviewSessionSnapshot | null;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const resolveHandoff = useAtomCommand(previewEnvironment.resolveHandoff, {
    reportFailure: false,
  });
  const permitted = useAtomValue(
    previewEnvironment.resolveHandoff.permissionAtom(threadRef.environmentId),
  );
  const [pending, setPending] = useState<"resumed" | "cancelled" | null>(null);
  const handoff = snapshot?.handoff;
  if (!snapshot || !handoff) return null;

  const resolve = async (outcome: "resumed" | "cancelled") => {
    setPending(outcome);
    const result = await resolveHandoff({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, tabId: snapshot.tabId, outcome },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not hand the tab back to the agent`,
        description: error instanceof Error ? error.message : undefined,
      });
    }
    setPending(null);
  };

  const busy = pending !== null;

  return (
    <div className="shrink-0 border-b border-border/60 bg-background px-2 py-2">
      <Alert variant="info" size="compact">
        <AlertTitle>{resolveMessage(HANDOFF_LABELS[handoff.kind])}</AlertTitle>
        <AlertDescription>
          <T>
            The agent needs you to finish this step: <Var>{handoff.reason}</Var>
          </T>
          {snapshot.backendKind === "extension" ? (
            <T>
              Complete it in the matching tab in Zen Browser on your computer, then hand the tab
              back to the agent.
            </T>
          ) : null}
        </AlertDescription>
        <AlertAction>
          <Button
            size="xs"
            variant="outline"
            disabled={!permitted || busy}
            onClick={() => void resolve("cancelled")}
          >
            {pending === "cancelled" ? <T>Cancelling…</T> : <T>Cancel</T>}
          </Button>
          <Button size="xs" disabled={!permitted || busy} onClick={() => void resolve("resumed")}>
            {pending === "resumed" ? <T>Handing back…</T> : <T>Done, hand back to agent</T>}
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
}
