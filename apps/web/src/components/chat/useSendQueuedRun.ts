import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { queuedSkillRestart } from "@t3tools/client-runtime/state/thread-execution";
import type {
  QueuedThreadRun,
  ThreadQueueWorkflowState,
} from "@t3tools/client-runtime/state/thread-workflows";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { useContext } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

// Queue actions and the composer's alternate submit share one pending confirmation per thread.
export const queueBusyRunAtom = Atom.family((_threadKey: string) => Atom.make<RunId | null>(null));

export function useSendQueuedRun() {
  const registry = useContext(RegistryContext);
  const view = useOwnerWindow();
  const m = useMessages();
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, { reportFailure: false });
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun, { reportFailure: false });
  return async (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    queued: QueuedThreadRun,
    activeRun: ThreadQueueWorkflowState["activeRun"],
  ) => {
    const queuedRunId = queued.run.id;
    const busy = queueBusyRunAtom(scopedThreadKey({ environmentId, threadId }));
    if (registry.get(busy) !== null) return;
    registry.set(busy, queuedRunId);
    let result = activeRun
      ? await promote({
          environmentId,
          input: { threadId, queuedRunId, targetRunId: activeRun.id },
        })
      : await resume({ environmentId, input: { threadId, runId: queuedRunId } });
    if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const restart = queuedSkillRestart(
        squashAtomCommandFailure(result),
        activeRun,
        queued.message,
        m,
      );
      if (restart) {
        const confirmed = await requestConfirmDialog(
          `${restart.title}\n${restart.message}`,
          { variant: "destructive" },
          view,
        );
        if (!confirmed) {
          registry.set(busy, null);
          return;
        }
        result = await promote({
          environmentId,
          input: { threadId, queuedRunId, ...restart.input },
        });
      }
    }
    registry.set(busy, null);
    if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not send queued message")),
        description:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      });
    }
  };
}
