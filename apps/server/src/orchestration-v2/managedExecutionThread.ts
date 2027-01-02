import type { OrchestrationV2ThreadShell, VerificationRunId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

type Origin = Pick<OrchestrationV2ThreadShell, "verificationRun" | "workflowRun">;

export const isVerificationThread = (shell: Pick<Origin, "verificationRun">) =>
  shell.verificationRun !== undefined;
export const isManagedExecutionThread = (shell: Origin) =>
  shell.workflowRun !== undefined || isVerificationThread(shell);

export const VerificationDispatchRun = Context.Reference<VerificationRunId | undefined>(
  "t3/orchestration-v2/VerificationDispatchRun",
  { defaultValue: () => undefined },
);

export const makeVerificationGuard = Effect.gen(function* () {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  return Effect.fn("VerificationGuard.isActive")(function* (
    thread: Pick<OrchestrationV2ThreadShell, "id" | "verificationRun">,
  ) {
    if (!thread.verificationRun) return false;
    if (Option.isNone(sql)) return true;
    const rows = yield* sql.value<{
      readonly found: number;
    }>`SELECT 1 AS found FROM verification_runs
      WHERE (id = ${thread.verificationRun.runId} OR executor_thread_id = ${thread.id}
        OR id IN (SELECT run_id FROM verification_repo_tracks WHERE thread_id = ${thread.id}))
        AND status IN ('queued','preparing','agent_running','checkpoint_wait','checking','reviewing','finalizing','paused','stopping')
      LIMIT 1`.pipe(Effect.orElseSucceed(() => [{ found: 1 }]));
    return rows.length > 0;
  });
});
