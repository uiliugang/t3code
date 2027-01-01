import { useAtomValue } from "@effect/atom-react";
import {
  shellSnapshotSequence,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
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
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { useEffect } from "react";
import {
  getLocalStorageItem,
  useLocalStorage,
  subscribeLocalStorageKey,
} from "./hooks/useLocalStorage";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentShell } from "./state/shell";
import { environmentSession, readEnvironmentScope, useEnvironmentSessionId } from "./state/session";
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
  owner: ScopedThreadRef;
  generation: number;
  sequence: number;
  session: string;
  input: CodeProvenanceInput;
  controller: AbortController;
  result?: CodeProvenanceResult;
  error?: boolean;
  minimized?: boolean;
  repositoryPath?: string | null;
};
export type Citation = {
  ref: ScopedThreadRef;
  repositoryPath?: string | null;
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
function readShell(ref: ScopedThreadRef) {
  return appAtomRegistry.get(environmentShell.stateValueAtom(ref.environmentId));
}

// A removal can be an archive, and a fresh snapshot can omit older threads.
// Either invalidates cached evidence until the server confirms the source again.
function lastRemoval(item: Trace | Citation, shell: EnvironmentShellState) {
  const removed = (id: ScopedThreadRef["threadId"]) => shell.removedAt.get(id) ?? 0;
  let latest = removed(item.ref.threadId);
  if (item.input.version.kind === "turn")
    latest = Math.max(latest, removed(item.input.version.threadId));
  if ("source" in item) {
    if ("runId" in item.source) latest = Math.max(latest, removed(item.source.threadId));
  } else {
    for (const turn of item.result?.turns ?? []) latest = Math.max(latest, removed(turn.threadId));
  }
  return latest;
}

export function useTraceCurrent(trace: Trace) {
  return useAtomValue(
    environmentShell.stateValueAtom(trace.ref.environmentId),
    (shell) => shell.generation === trace.generation && lastRemoval(trace, shell) <= trace.sequence,
  );
}

export function useCitationVersion(item: Citation) {
  return useAtomValue(
    environmentShell.stateValueAtom(item.ref.environmentId),
    (shell) => shell.generation + "/" + lastRemoval(item, shell),
  );
}

export function canReadCitation(item: Citation) {
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(item.ref.environmentId));
  return (
    AsyncResult.getOrElse(session, () => null)?.sessionId === item.session &&
    canReadSource(item.ref, "runId" in item.source || item.input.version.kind === "turn")
  );
}

export function useVerifySource() {
  const request = useAtomCommand(reviewEnvironment.codeProvenance, { reportFailure: false });
  return async (item: Citation, signal?: AbortSignal) => {
    if (!provenanceEnabled() || signal?.aborted || !canReadCitation(item)) return false;
    const before = readShell(item.ref);
    const result = await request(
      { environmentId: item.ref.environmentId, input: item.input },
      signal ? { signal } : undefined,
    );
    const after = readShell(item.ref);
    return (
      !signal?.aborted &&
      provenanceEnabled() &&
      canReadCitation(item) &&
      before.generation === after.generation &&
      lastRemoval(item, before) === lastRemoval(item, after) &&
      result._tag === "Success" &&
      matchesSource(item, result.value)
    );
  };
}

export function useTraceCode(ref: ScopedThreadRef | null, owner = ref) {
  const [enabled] = useCodeProvenanceSetting();
  const session = useEnvironmentSessionId(ref?.environmentId ?? null);
  const request = useAtomCommand(reviewEnvironment.codeProvenance, { reportFailure: false });
  if (!enabled || !ref || !owner || !session) return null;
  return async (input: CodeProvenanceInput, repositoryPath?: string | null) => {
    if (!provenanceEnabled() || !canReadSource(ref, input.version.kind === "turn")) return;
    closeTrace();
    const shell = readShell(ref);
    const trace: Trace = {
      ref,
      owner,
      generation: shell.generation,
      sequence: shellSnapshotSequence(shell) ?? 0,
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
  const verify = useVerifySource();
  return async (items: readonly Citation[]) => {
    if (!ref) return false;
    const key = scopedThreadKey(ref);
    const valid: Citation[] = [];
    for (const item of items) {
      if (!provenanceEnabled() || useProvenance.getState().quotes[key] !== items) return false;
      if (await verify(item)) valid.push(item);
    }
    if (!provenanceEnabled() || useProvenance.getState().quotes[key] !== items) return false;
    if (items.length !== valid.length) {
      setQuotes(key, valid);
      return false;
    }
    return readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope);
  };
}
