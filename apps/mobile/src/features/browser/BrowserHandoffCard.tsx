import type {
  EnvironmentId,
  PreviewHandoffKind,
  PreviewSessionSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";

const HANDOFF_LABELS: Readonly<Record<PreviewHandoffKind, string | Msg>> = {
  login: msg({ context: "browser handoff reason" })`Sign-in required`,
  captcha: msg({ context: "browser handoff reason" })`Verification required`,
  approval: msg({ context: "browser handoff reason" })`Confirmation required`,
  other: msg({ context: "browser handoff reason" })`Action required`,
};

export function BrowserHandoffCard({
  environmentId,
  threadId,
  snapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly snapshot: PreviewSessionSnapshot;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const resolveHandoff = useAtomCommand(previewEnvironment.resolveHandoff, {
    reportFailure: false,
  });
  const permitted = useAtomValue(previewEnvironment.resolveHandoff.permissionAtom(environmentId));
  const [pending, setPending] = useState<"resumed" | "cancelled" | null>(null);
  const handoff = snapshot.handoff;
  if (!handoff) return null;

  const resolve = async (outcome: "resumed" | "cancelled") => {
    setPending(outcome);
    const result = await resolveHandoff({
      environmentId,
      input: { threadId, tabId: snapshot.tabId, outcome },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not hand the tab back to the agent`,
        error instanceof Error ? error.message : undefined,
      );
    }
    setPending(null);
  };

  const busy = pending !== null;

  return (
    <View className="gap-2 border-b border-secondary-border bg-secondary px-3 py-2">
      <AppText className="text-sm font-medium">
        {resolveMessage(HANDOFF_LABELS[handoff.kind])}
      </AppText>
      <AppText className="text-xs text-foreground-muted">
        {gt`The agent needs you to finish this step: ${{ reason: handoff.reason }}`}
      </AppText>
      {snapshot.backendKind === "extension" ? (
        <AppText className="text-xs text-foreground-muted">
          {gt`Complete it in the matching tab in Zen Browser on your computer, then hand the tab back to the agent.`}
        </AppText>
      ) : null}
      <View className="flex-row justify-end gap-2">
        <Button
          label={pending === "cancelled" ? gt`Cancelling…` : gt`Cancel`}
          tone="secondary"
          size="compact"
          disabled={!permitted || busy}
          onPress={() => void resolve("cancelled")}
        />
        <Button
          label={pending === "resumed" ? gt`Handing back…` : gt`Done, hand back to agent`}
          size="compact"
          disabled={!permitted || busy}
          onPress={() => void resolve("resumed")}
        />
      </View>
    </View>
  );
}
