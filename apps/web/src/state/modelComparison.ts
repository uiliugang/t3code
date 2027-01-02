import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type ModelComparison,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";
import { threadEnvironment } from "./threads";

const disabled = Atom.make(null);
export function useModelComparison(ref: ScopedThreadRef | null, details = false) {
  const settings = useAtomValue(
    ref ? serverEnvironment.settingsValueAtom(ref.environmentId) : disabled,
  );
  const canRead = useEnvironmentScope(ref?.environmentId ?? null, AuthOrchestrationReadScope);
  const canReadFiles = useEnvironmentScope(ref?.environmentId ?? null, AuthFilesystemReadScope);
  const enabled = !!settings?.modelComparisonEnabled && canRead;
  const query = useEnvironmentQuery(
    ref && enabled
      ? threadEnvironment.modelComparison({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, evidence: details && canReadFiles },
        })
      : null,
  );
  return { ...query, enabled, canReadFiles };
}

export function comparisonCounts(batch: ModelComparison) {
  const pending = batch.candidates.filter((candidate) =>
    ["preparing", "running", "waiting", "uncertain"].includes(candidate.status),
  ).length;
  return {
    ended: batch.candidates.length - pending,
    total: batch.candidates.length,
    issues: batch.candidates.filter((candidate) =>
      ["failed", "startup-failed", "unavailable", "cancelled", "uncertain"].includes(
        candidate.status,
      ),
    ).length,
  };
}
