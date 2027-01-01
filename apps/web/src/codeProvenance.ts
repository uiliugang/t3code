import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type CodeProvenanceInput,
  type CodeProvenanceResult,
  type ScopedThreadRef,
  type ProvenanceTurn,
  type ProvenanceSegment,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { useEffect } from "react";
import {
  getLocalStorageItem,
  useLocalStorage,
  subscribeLocalStorageKey,
} from "./hooks/useLocalStorage";
import { readEnvironmentScope, useEnvironmentSessionId } from "./state/session";
import { reviewEnvironment } from "./state/review";
import { useAtomCommand } from "./state/use-atom-command";

const preference = "t3code:code-provenance";
export function useCodeProvenanceSetting() {
  return useLocalStorage(preference, false, Schema.Boolean);
}
export function provenanceEnabled() {
  return getLocalStorageItem(preference, Schema.Boolean) === true;
}

export type Trace = {
  ref: ScopedThreadRef;
  session: string;
  input: CodeProvenanceInput;
  controller: AbortController;
  result?: CodeProvenanceResult;
  error?: boolean;
  minimized?: boolean;
  repositoryPath?: string | null;
};
export type Citation = {
  session: string;
  input: CodeProvenanceInput;
  revision: string;
  source: ProvenanceSegment | Pick<ProvenanceTurn, "runId" | "threadId">;
  digest: string;
  preview: string;
  text: string;
};
type State = {
  current: Trace | null;
  summaries: ReadonlyMap<string, string>;
  quotes: Record<string, readonly Citation[]>;
};
export const useProvenance = create<State>(() => ({
  current: null,
  quotes: {},
  summaries: new Map(),
}));

export function useProvenanceLifetime() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a Labs preference change in another window must also abort this window's request
  useEffect(
    () =>
      subscribeLocalStorageKey(preference, () => {
        if (!provenanceEnabled()) closeTrace();
      }),
    [],
  );
}
export function rememberSummary(key: string, summary: string) {
  useProvenance.setState((state) => {
    const summaries = new Map(state.summaries);
    summaries.set(key, summary);
    if (summaries.size > 32) summaries.delete(summaries.keys().next().value!);
    return { summaries };
  });
}
export function closeTrace() {
  useProvenance.getState().current?.controller.abort();
  useProvenance.setState({ current: null });
}

export function updateTrace(trace: Trace, patch: Partial<Trace>) {
  const current = useProvenance.getState().current;
  if (
    current?.controller !== trace.controller ||
    trace.controller.signal.aborted ||
    !provenanceEnabled()
  )
    return;
  useProvenance.setState({ current: { ...current, ...patch } });
}
export function evidenceDigest(value: ProvenanceTurn | ProvenanceSegment) {
  return fileContentRevision(JSON.stringify(value));
}
export function matchesSource(citation: Citation, result: CodeProvenanceResult) {
  const source = citation.source;
  if (result.stale || result.revision !== citation.revision) return false;
  return "runId" in source
    ? result.turns.some(
        (turn) =>
          turn.runId === source.runId &&
          turn.threadId === source.threadId &&
          evidenceDigest(turn) === citation.digest,
      )
    : result.segments.some((segment) => evidenceDigest(segment) === citation.digest);
}
export function setQuotes(key: string, items: readonly Citation[]) {
  useProvenance.setState((state) => ({ quotes: { ...state.quotes, [key]: items } }));
}
export function canReadSource(ref: ScopedThreadRef, history: boolean) {
  return (
    readEnvironmentScope(ref.environmentId, AuthFilesystemReadScope) &&
    (!history || readEnvironmentScope(ref.environmentId, AuthOrchestrationReadScope))
  );
}
export function useTraceCode(ref: ScopedThreadRef | null) {
  const [enabled] = useCodeProvenanceSetting();
  const session = useEnvironmentSessionId(ref?.environmentId ?? null);
  const request = useAtomCommand(reviewEnvironment.codeProvenance, { reportFailure: false });
  if (!enabled || !ref || !session) return null;
  return async (input: CodeProvenanceInput, repositoryPath?: string | null) => {
    if (!provenanceEnabled() || !canReadSource(ref, input.version.kind === "turn")) return;
    closeTrace();
    const trace: Trace = {
      ref,
      input,
      session,
      controller: new AbortController(),
      repositoryPath: repositoryPath ?? null,
    };
    useProvenance.setState({ current: trace });
    const response = await request(
      { environmentId: ref.environmentId, input },
      { signal: trace.controller.signal },
    );
    updateTrace(trace, response._tag === "Success" ? { result: response.value } : { error: true });
  };
}

export function useValidateProvenance(ref: ScopedThreadRef | null) {
  const session = useEnvironmentSessionId(ref?.environmentId ?? null);
  const request = useAtomCommand(reviewEnvironment.codeProvenance, { reportFailure: false });
  return async (items: readonly Citation[]) => {
    if (!ref) return false;
    const key = scopedThreadKey(ref);
    const valid: Citation[] = [];
    for (const item of items) {
      if (!provenanceEnabled() || useProvenance.getState().quotes[key] !== items) return false;
      const history = "runId" in item.source;
      if (item.session !== session || !canReadSource(ref, history)) continue;
      const result = await request({ environmentId: ref.environmentId, input: item.input });
      if (
        result._tag === "Success" &&
        matchesSource(item, result.value) &&
        canReadSource(ref, history)
      )
        valid.push(item);
    }
    if (!provenanceEnabled() || useProvenance.getState().quotes[key] !== items) return false;
    if (items.length !== valid.length) {
      setQuotes(key, valid);
      return false;
    }
    return readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope);
  };
}
