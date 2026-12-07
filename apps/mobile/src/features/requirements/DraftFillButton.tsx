import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId, WorkItemDraft } from "@t3tools/contracts";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { Button } from "../../components/ui/Button";
import { useEnvironmentServerConfig } from "../../state/entities";

export function DraftFillButton({
  environmentId,
  projectId,
  threadId,
  context,
  disabled,
  onDraft,
  onBusyChange,
  onError,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadId?: ThreadId | undefined;
  context: string;
  disabled?: boolean;
  onDraft: (draft: WorkItemDraft) => void;
  onBusyChange: (busy: boolean) => void;
  onError?: (message: string | null) => void;
}) {
  const t = useUiTranslation();
  const config = useEnvironmentServerConfig(environmentId);
  const allowed = useAtomValue(
    serverEnvironment.generateWorkItemDraft.permissionAtom(environmentId),
  );
  const generate = useAtomCommand(serverEnvironment.generateWorkItemDraft, {
    reportFailure: !onError,
  });
  const [busy, setBusy] = useState(false);
  const trimmedContext = context.trim();
  return (
    <Button
      label={t(busy ? "Generating draft..." : "Fill with agent")}
      icon="robot"
      loading={busy}
      disabled={
        disabled ||
        busy ||
        !allowed ||
        (!trimmedContext && !threadId) ||
        context.length > 16000 ||
        config?.workItemDraftGeneration !== true
      }
      onPress={async () => {
        setBusy(true);
        onBusyChange(true);
        onError?.(null);
        const result = await generate({
          environmentId,
          input: {
            projectId,
            ...(trimmedContext ? { context } : {}),
            ...(threadId ? { threadId } : {}),
          },
        });
        setBusy(false);
        onBusyChange(false);
        if (result._tag === "Success") onDraft(result.value);
        else {
          const failure = squashAtomCommandFailure(result);
          onError?.(
            failure instanceof Error
              ? t(failure.message)
              : t("Could not generate a draft. Try again or fill in the fields manually."),
          );
        }
      }}
    />
  );
}
