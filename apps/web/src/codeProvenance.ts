import { useAtomValue } from "@effect/atom-react";
import {
  shellSnapshotSequence,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type AuthSessionState,
  type CodeProvenanceInput,
  type CodeProvenanceResult,
  type ScopedThreadRef,
  type ProvenanceTurn,
  type ProvenanceSegment,
} from "@t3tools/contracts";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { useEffect } from "react";
import {
  getLocalStorageItem,
  useLocalStorage,
  subscribeLocalStorageKey,
} from "./hooks/useLocalStorage";
import {
  clearStoredProvenanceQuotes,
  provenanceLinesFingerprint,
  provenanceScopeFingerprint,
  readStoredProvenanceQuotes,
  storeProvenanceSummary,
  readProvenanceSummary,
  storedQuoteIdentityKey,
  writeStoredProvenanceQuotes,
  type PersistedOrigin,
  type StoredProvenanceQuote,
} from "./codeProvenancePersistence";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentShell } from "./state/shell";
import { environmentSession, sessionHasScope, useEnvironmentSessionId } from "./state/session";
import { reviewEnvironment } from "./state/review";
import { useAtomCommand } from "./state/use-atom-command";

const preference = "t3code:code-provenance";
export function useCodeProvenanceSetting() {
  return useLocalStorage(preference, false, Schema.Boolean);
}
export function provenanceEnabled() {
  return getLocalStorageItem(preference, Schema.Boolean) === true;
}

export type CitationOrigin =
  | PersistedOrigin
  | { readonly kind: "summary"; readonly threadId: ThreadId; readonly runId: RunId };

export type Trace = {
  ref: ScopedThreadRef;
  owner: ScopedThreadRef;
  ownerSession?: string;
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
  source:
    | ProvenanceSegment
    | (Pick<ProvenanceTurn, "runId" | "threadId"> & { readonly messageId?: MessageId });
  digest: string;
  preview: string;
  text: string;
  owner?: ScopedThreadRef;
  ownerSession?: string;
  origin?: CitationOrigin;
  linesDigest?: string;
  lineCount?: number;
  unavailable?: boolean;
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
        if (!provenanceEnabled()) {
          closeTrace();
          forgetSummaries();
        }
      }),
    [],
  );
}
export function summaryIdentity(trace: Trace, turn: ProvenanceTurn) {
  const { input, result } = trace;
  const digest = evidenceDigest(turn);
  const key = result?.summaryKeys?.[digest];
  const identity = JSON.stringify([
    trace.ref.environmentId,
    trace.session,
    trace.owner.environmentId,
    trace.ownerSession,
    input.cwd,
    input.repositoryTarget,
    input.path,
    input.side,
    input.startLine,
    input.version,
    input.blob,
    provenanceLinesFingerprint(result?.verifiedLines ?? input.lines),
    result?.revision,
    digest,
    key && fileContentRevision(key),
  ]);
  return { identity, key };
}

function cacheSummary(key: string, summary: string) {
  useProvenance.setState((state) => {
    const summaries = new Map(state.summaries);
    summaries.set(key, summary);
    if (summaries.size > 32) summaries.delete(summaries.keys().next().value!);
    return { summaries };
  });
}

export function summaryReadable(trace: Trace) {
  const source = readSessionSnapshot(trace.ref.environmentId);
  const owner = readSessionSnapshot(trace.owner.environmentId);
  const shell = readShell(trace.ref);
  return (
    provenanceEnabled() &&
    !trace.controller.signal.aborted &&
    source.kind === "ready" &&
    source.sessionId === trace.session &&
    source.files &&
    source.history &&
    owner.kind === "ready" &&
    owner.sessionId === trace.ownerSession &&
    shell.generation === trace.generation &&
    lastRemoval(trace, shell) <= trace.sequence
  );
}

export function rememberSummary(trace: Trace, turn: ProvenanceTurn, summary: string) {
  if (!summaryReadable(trace)) return;
  const { identity, key } = summaryIdentity(trace, turn);
  cacheSummary(identity, summary);
  if (key) storeProvenanceSummary(identity, key, summary);
}

function restoreSummaries(trace: Trace) {
  if (!trace.result?.summaryKeys || trace.result.stale || !summaryReadable(trace)) return;
  for (const turn of trace.result.turns) {
    const { identity, key } = summaryIdentity(trace, turn);
    if (!key || useProvenance.getState().summaries.has(identity)) continue;
    const summary = readProvenanceSummary(identity, key);
    if (summary) cacheSummary(identity, summary);
  }
}

/** Drops cached model summaries for revoked material, without generating anything. */
export function forgetSummaries(environmentId?: EnvironmentId, sessionId?: string) {
  useProvenance.setState((state) => {
    if (state.summaries.size === 0) return state;
    const summaries = new Map<string, string>();
    for (const [key, value] of state.summaries) {
      let drop = environmentId === undefined;
      if (environmentId !== undefined) {
        try {
          const parsed: unknown = JSON.parse(key);
          if (
            Array.isArray(parsed) &&
            parsed[0] === String(environmentId) &&
            (sessionId === undefined || parsed[1] === sessionId)
          ) {
            drop = true;
          }
        } catch {
          // An unreadable cache key cannot be attributed to another scope; clear it on revoke.
          drop = true;
        }
      }
      if (!drop) summaries.set(key, value);
    }
    return summaries.size === state.summaries.size ? state : { summaries };
  });
}

function pruneStaleSummaries() {
  useProvenance.setState((state) => {
    if (state.summaries.size === 0) return state;
    const summaries = new Map<string, string>();
    for (const [key, value] of state.summaries) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(key);
      } catch {
        continue;
      }
      if (
        !Array.isArray(parsed) ||
        typeof parsed[0] !== "string" ||
        typeof parsed[1] !== "string"
      ) {
        continue;
      }
      const snapshot = readSessionSnapshot(EnvironmentId.make(parsed[0]));
      if (snapshot.kind === "ready") {
        if (snapshot.sessionId === parsed[1] && snapshot.files && snapshot.history) {
          summaries.set(key, value);
        }
      } else {
        // Keep an offline cache until the source session answers again.
        summaries.set(key, value);
      }
    }
    return summaries.size === state.summaries.size ? state : { summaries };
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
function citationLinesDigest(item: Citation): string | undefined {
  return item.linesDigest ?? item.input.linesDigest ?? provenanceLinesFingerprint(item.input.lines);
}

function citationLineCount(item: Citation): number {
  return item.lineCount ?? item.input.lines.length;
}

/**
 * Accepts only lines recovered by the server for the locator's complete range and fingerprint.
 * Older servers omit `verifiedLines`, and any mismatch fails closed.
 */
function verifiedCitationLines(
  item: Citation,
  result: CodeProvenanceResult,
): ReadonlyArray<string> | null {
  if (result.stale || result.revision !== item.revision) return null;
  const digest = citationLinesDigest(item);
  const lines = result.verifiedLines;
  if (digest === undefined || lines === undefined) return null;
  if (lines.length !== citationLineCount(item)) return null;
  if (provenanceLinesFingerprint(lines) !== digest) return null;
  return lines;
}

/** Sends only empty placeholders and the fingerprint so the server recovers the source lines. */
function citationRequestInput(item: Citation): CodeProvenanceInput | null {
  const digest = citationLinesDigest(item);
  const lineCount = citationLineCount(item);
  if (digest === undefined || lineCount < 1 || lineCount > 100) return null;
  if (!/^\d+:[0-9a-f]{64}$/.test(digest)) return null;
  return {
    ...item.input,
    lines: Array.from({ length: lineCount }, () => ""),
    linesDigest: digest,
  };
}

function citationInputWithLines(item: Citation, lines: ReadonlyArray<string>): CodeProvenanceInput {
  return {
    ...item.input,
    lines: [...lines],
    linesDigest: citationLinesDigest(item) ?? provenanceLinesFingerprint(lines),
  };
}

function matchesSource(citation: Citation, result: CodeProvenanceResult) {
  if (verifiedCitationLines(citation, result) === null) return false;
  const source = citation.source;
  return "runId" in source
    ? result.turns.some(
        (turn) =>
          turn.runId === source.runId &&
          turn.threadId === source.threadId &&
          evidenceDigest(turn) === citation.digest &&
          (source.messageId === undefined ||
            turn.messages.some((message) => message.id === source.messageId)),
      )
    : result.segments.some((segment) => evidenceDigest(segment) === citation.digest);
}

function persistedOrigin(origin: CitationOrigin): PersistedOrigin | null {
  switch (origin.kind) {
    case "segment":
      return { kind: "segment", start: origin.start, end: origin.end, sha: origin.sha };
    case "turn":
      return {
        kind: "turn",
        threadId: String(origin.threadId),
        runId: String(origin.runId),
      };
    case "message":
      return {
        kind: "message",
        threadId: String(origin.threadId),
        runId: String(origin.runId),
        messageId: String(origin.messageId),
      };
    case "summary":
      return null;
  }
}

function citationRecordParts(item: Citation): StoredProvenanceQuote | null {
  if (!item.origin || !item.owner || !item.ownerSession) return null;
  const origin = persistedOrigin(item.origin);
  if (origin === null) return null;
  const lineCount = item.lineCount ?? item.input.lines.length;
  if (lineCount === 0) return null;
  const linesDigest =
    item.linesDigest ?? item.input.linesDigest ?? provenanceLinesFingerprint(item.input.lines);
  return {
    ownerThreadId: String(item.owner.threadId),
    sourceEnvironmentId: String(item.ref.environmentId),
    sourceThreadId: String(item.ref.threadId),
    sourceScope: provenanceScopeFingerprint(String(item.ref.environmentId), item.session),
    repositoryPath: item.repositoryPath ?? null,
    cwd: item.input.cwd,
    path: item.input.path,
    startLine: item.input.startLine,
    lineCount,
    side: item.input.side,
    version: item.input.version,
    ...(item.input.repositoryTarget ? { repositoryTarget: item.input.repositoryTarget } : {}),
    ...(item.input.blob ? { blob: item.input.blob } : {}),
    linesDigest,
    revision: item.revision,
    origin,
    digest: item.digest,
  };
}

function storedQuoteFromCitation(item: Citation): StoredProvenanceQuote | null {
  if (item.unavailable) return null;
  return citationRecordParts(item);
}

function citationIdentityKey(item: Citation): string | null {
  const record = citationRecordParts(item);
  return record ? storedQuoteIdentityKey(record) : null;
}

type OwnerScope = { readonly environmentId: EnvironmentId; readonly session: string };

function ownerScopeOfCitation(item: Citation): OwnerScope | null {
  if (!item.owner || !item.ownerSession) return null;
  return { environmentId: item.owner.environmentId, session: item.ownerSession };
}

/** Keeps draft citations in storage in sync with the in-memory list, per owner session/environment. */
function syncStoredQuotes(
  key: string,
  next: readonly Citation[],
  previous: readonly Citation[],
): void {
  const parsed = parseScopedThreadKey(key);
  const ownerThreadId =
    parsed?.threadId ?? next[0]?.owner?.threadId ?? previous[0]?.owner?.threadId;
  const ownerEnvironmentId =
    parsed?.environmentId ?? next[0]?.owner?.environmentId ?? previous[0]?.owner?.environmentId;
  if (!ownerThreadId || !ownerEnvironmentId) return;

  const collect = (items: readonly Citation[]) => {
    const byScope = new Map<
      string,
      { scope: OwnerScope; records: Map<string, StoredProvenanceQuote> }
    >();
    for (const item of items) {
      const scope = ownerScopeOfCitation(item);
      if (!scope) continue;
      const scopeKey = provenanceScopeFingerprint(String(scope.environmentId), scope.session);
      let entry = byScope.get(scopeKey);
      if (!entry) {
        entry = { scope, records: new Map() };
        byScope.set(scopeKey, entry);
      }
      const record = storedQuoteFromCitation(item);
      if (record) entry.records.set(storedQuoteIdentityKey(record), record);
    }
    return byScope;
  };

  const nextByScope = collect(next);
  const previousByScope = collect(previous);
  for (const scopeKey of new Set([...nextByScope.keys(), ...previousByScope.keys()])) {
    const nextEntry = nextByScope.get(scopeKey);
    const previousEntry = previousByScope.get(scopeKey);
    const scope = nextEntry?.scope ?? previousEntry!.scope;
    const nextRecords = nextEntry?.records ?? new Map<string, StoredProvenanceQuote>();
    const previousRecords = previousEntry?.records ?? new Map<string, StoredProvenanceQuote>();
    const removed = new Set<string>();
    for (const recordKey of previousRecords.keys()) {
      if (!nextRecords.has(recordKey)) removed.add(recordKey);
    }
    if (removed.size === 0 && nextRecords.size === 0) continue;

    // Only remove records previously represented in memory, so stored citations that are still
    // waiting for recovery are never overwritten by an incremental in-memory update.
    const stored = readStoredForThread(
      scope.environmentId,
      ThreadId.make(ownerThreadId),
      scope.session,
    );
    const merged = new Map<string, StoredProvenanceQuote>();
    for (const record of stored) {
      const recordKey = storedQuoteIdentityKey(record);
      if (!removed.has(recordKey)) merged.set(recordKey, record);
    }
    for (const [recordKey, record] of nextRecords) merged.set(recordKey, record);
    writeStoredProvenanceQuotes(String(scope.environmentId), scope.session, String(ownerThreadId), [
      ...merged.values(),
    ]);
  }
}

function commitQuotes(
  key: string,
  update: (previous: readonly Citation[]) => readonly Citation[],
  options: { readonly sync?: boolean } = {},
): void {
  const previous = useProvenance.getState().quotes[key] ?? [];
  const next = update(previous);
  if (next === previous) return;
  useProvenance.setState((state) => {
    const quotes = { ...state.quotes };
    if (next.length === 0) delete quotes[key];
    else quotes[key] = next;
    return { quotes };
  });
  if (options.sync !== false) syncStoredQuotes(key, next, previous);
}

export function setQuotes(key: string, items: readonly Citation[]) {
  commitQuotes(key, (previous) => (previous === items ? previous : items));
}

const quoteClearGenerations = new Map<string, number>();

function quoteClearGeneration(key: string): number {
  return quoteClearGenerations.get(key) ?? 0;
}

// A recheck replaces the citation object. Keep only its edit identity, never a reference
// to the old citation, whose source may no longer be readable.
const citationEdits = new WeakMap<Citation, symbol>();
const restoredEdit = Symbol();
function editOf(item: Citation) {
  const edit = citationEdits.get(item) ?? Symbol();
  citationEdits.set(item, edit);
  return edit;
}

function trackRecovered(item: Citation, previous?: Citation): Citation {
  citationEdits.set(item, previous ? editOf(previous) : restoredEdit);
  return item;
}

/**
 * Clears the draft citations that were sent, including stored locators still waiting for recovery,
 * and invalidates any recovery already in flight. Citations the user quoted after the send began
 * are newer edits and stay in both memory and storage.
 */
export function clearSentQuotes(key: string, sent: readonly Citation[]) {
  const current = useProvenance.getState().quotes[key] ?? [];
  const sentItems = new Set([restoredEdit, ...sent.map(editOf)]);
  const next = current.filter((item) => !sentItems.has(editOf(item)));
  const parsed = parseScopedThreadKey(key);
  const ownerThreadId =
    parsed?.threadId ?? sent.find((item) => item.owner !== undefined)?.owner?.threadId;
  const scopes = new Map<string, OwnerScope>();
  const addScope = (scope: OwnerScope) => {
    scopes.set(provenanceScopeFingerprint(String(scope.environmentId), scope.session), scope);
  };
  for (const item of current) {
    const scope = ownerScopeOfCitation(item);
    if (scope) addScope(scope);
  }
  for (const item of sent) {
    const scope = ownerScopeOfCitation(item);
    if (scope) addScope(scope);
  }
  if (parsed) {
    const snapshot = readSessionSnapshot(parsed.environmentId);
    if (snapshot.kind === "ready" && snapshot.sessionId !== null) {
      addScope({ environmentId: parsed.environmentId, session: snapshot.sessionId });
    }
  }
  quoteClearGenerations.set(key, quoteClearGeneration(key) + 1);
  const preservedKeys = new Set<string>();
  for (const item of next) {
    const record = storedQuoteFromCitation(item);
    if (record) preservedKeys.add(storedQuoteIdentityKey(record));
  }
  commitQuotes(
    key,
    (previous) => {
      const kept = previous.filter((item) => !sentItems.has(editOf(item)));
      return kept.length === previous.length ? previous : kept;
    },
    { sync: false },
  );
  if (ownerThreadId === undefined) {
    syncStoredQuotes(key, next, current);
    return;
  }
  for (const scope of scopes.values()) {
    const records = readStoredForThread(scope.environmentId, ownerThreadId, scope.session);
    const dropped = new Set(
      records.map(storedQuoteIdentityKey).filter((recordKey) => !preservedKeys.has(recordKey)),
    );
    removeStoredRecords(scope.environmentId, ownerThreadId, scope.session, dropped);
  }
}

export function removeQuote(key: string, quote: Citation) {
  commitQuotes(key, (previous) => {
    const next = previous.filter((item) => item !== quote);
    return next.length === previous.length ? previous : next;
  });
}

export function canReadSource(ref: ScopedThreadRef, history: boolean) {
  const snapshot = readSessionSnapshot(ref.environmentId);
  return snapshot.kind === "ready" && snapshot.files && (!history || snapshot.history);
}

type EnvironmentSessionSnapshot =
  | {
      readonly kind: "ready";
      readonly sessionId: string | null;
      readonly files: boolean;
      readonly history: boolean;
      readonly operate: boolean;
    }
  | { readonly kind: "pending" }
  | { readonly kind: "failed" };

const EMPTY_SESSION_STATE_ATOM = Atom.make(AsyncResult.initial<AuthSessionState>());

function readSessionResult(environmentId: EnvironmentId) {
  return appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
}

/** True only for a settled authenticated session, not a stale value while SWR revalidates. */
export function readSessionReady(environmentId: EnvironmentId): boolean {
  const result = readSessionResult(environmentId);
  return !result.waiting && result._tag === "Success";
}

/** True while the identity or scopes are being revalidated, instead of trusting the stale answer. */
export function useSessionVerifying(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? EMPTY_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(environmentId),
    (result) => result.waiting || result._tag !== "Success",
  );
}

/** Distinguishes a denied scope from a pending or failed session lookup. */
export function readSessionSnapshot(environmentId: EnvironmentId): EnvironmentSessionSnapshot {
  const result = readSessionResult(environmentId);
  // SWR keeps the previous session id while revalidating; never report it as ready.
  if (result.waiting) return { kind: "pending" };
  const session = AsyncResult.getOrElse(result, () => null);
  if (session !== null) {
    return {
      kind: "ready",
      sessionId: session.sessionId ?? null,
      files: sessionHasScope(result, AuthFilesystemReadScope),
      history: sessionHasScope(result, AuthOrchestrationReadScope),
      operate: sessionHasScope(result, AuthOrchestrationOperateScope),
    };
  }
  return result._tag === "Failure" ? { kind: "failed" } : { kind: "pending" };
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

function citationNeedsHistory(item: Citation) {
  return (
    "runId" in item.source ||
    item.input.version.kind === "turn" ||
    item.origin?.kind === "turn" ||
    item.origin?.kind === "message"
  );
}

function recordNeedsHistory(record: StoredProvenanceQuote) {
  return record.origin.kind !== "segment" || record.version.kind === "turn";
}

export function canReadCitation(item: Citation) {
  if (item.unavailable) return false;
  const source = readSessionSnapshot(item.ref.environmentId);
  if (source.kind !== "ready" || source.sessionId !== item.session) return false;
  if (!source.files || (citationNeedsHistory(item) && !source.history)) return false;
  if (item.owner && item.ownerSession) {
    const owner = readSessionSnapshot(item.owner.environmentId);
    if (owner.kind !== "ready" || owner.sessionId !== item.ownerSession) return false;
  }
  return true;
}

function sanitizedCitation(item: Citation): Citation {
  const lineCount = item.lineCount ?? item.input.lines.length;
  return {
    ...item,
    unavailable: true,
    text: "",
    preview: "",
    lineCount,
    input: { ...item.input, lines: [] },
    source:
      "runId" in item.source ? item.source : { ...item.source, title: "", author: "", time: 0 },
  };
}

export function useVerifySource() {
  const request = useAtomCommand(reviewEnvironment.codeProvenance, { reportFailure: false });
  return async (item: Citation, signal?: AbortSignal) => {
    if (!provenanceEnabled() || signal?.aborted || !canReadCitation(item)) return false;
    const input = citationRequestInput(item);
    if (input === null) return false;
    const before = readShell(item.ref);
    const result = await request(
      { environmentId: item.ref.environmentId, input },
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
    const source = readSessionSnapshot(ref.environmentId);
    const ownerSnapshot = readSessionSnapshot(owner.environmentId);
    if (
      !provenanceEnabled() ||
      source.kind !== "ready" ||
      !source.files ||
      (input.version.kind === "turn" && !source.history) ||
      !source.sessionId ||
      ownerSnapshot.kind !== "ready"
    )
      return;
    closeTrace();
    const shell = readShell(ref);
    const trace: Trace = {
      ref,
      owner,
      ...(ownerSnapshot.sessionId ? { ownerSession: ownerSnapshot.sessionId } : {}),
      generation: shell.generation,
      sequence: shellSnapshotSequence(shell) ?? 0,
      input,
      session: source.sessionId,
      controller: new AbortController(),
      repositoryPath: repositoryPath ?? null,
    };
    useProvenance.setState({ current: trace });
    const response = await request(
      { environmentId: ref.environmentId, input },
      { signal: trace.controller.signal },
    );
    if (response._tag === "Success") restoreSummaries({ ...trace, result: response.value });
    updateTrace(trace, response._tag === "Success" ? { result: response.value } : { error: true });
  };
}

export function useValidateProvenance(ref: ScopedThreadRef | null) {
  const verify = useVerifySource();
  return async (items: readonly Citation[]) => {
    if (!ref) return false;
    const key = scopedThreadKey(ref);
    const pending = () =>
      readSessionSnapshot(ref.environmentId).kind === "pending" ||
      items.some(
        (item) =>
          readSessionSnapshot(item.ref.environmentId).kind === "pending" ||
          (item.owner !== undefined &&
            item.ownerSession !== undefined &&
            readSessionSnapshot(item.owner.environmentId).kind === "pending"),
      );
    // A revalidating session is not a denial: block the send without dropping citations or locators.
    if (pending()) return false;
    const valid: Citation[] = [];
    for (const item of items) {
      if (!provenanceEnabled() || useProvenance.getState().quotes[key] !== items) return false;
      if (await verify(item)) valid.push(item);
      if (pending()) return false;
    }
    if (!provenanceEnabled() || useProvenance.getState().quotes[key] !== items) return false;
    if (pending()) return false;
    if (items.length !== valid.length) {
      setQuotes(key, valid);
      return false;
    }
    const owner = readSessionSnapshot(ref.environmentId);
    return owner.kind === "ready" && owner.operate;
  };
}

// Draft citation recovery restores only server-verified lines matched to the stored fingerprint;
// stored excerpts and summaries never return.

export type ProvenanceQuoteLabels = {
  readonly candidate: (turn: Pick<ProvenanceTurn, "title" | "ordinal" | "lines">) => string;
  readonly uncommitted: string;
};

type CommandResult<T> =
  | { readonly _tag: "Success"; readonly value: T }
  | { readonly _tag: "Failure" };

export type ProvenanceQuoteIO = {
  readonly requestProvenance: (
    target: { readonly environmentId: EnvironmentId; readonly input: CodeProvenanceInput },
    call?: { readonly signal: AbortSignal },
  ) => Promise<CommandResult<CodeProvenanceResult>>;
};

function recordInput(record: StoredProvenanceQuote, lines: string[]): CodeProvenanceInput {
  return {
    cwd: record.cwd,
    ...(record.repositoryTarget ? { repositoryTarget: record.repositoryTarget } : {}),
    path: record.path,
    startLine: record.startLine,
    lines,
    side: record.side,
    version: record.version,
    ...(record.blob ? { blob: record.blob } : {}),
    linesDigest: record.linesDigest,
  };
}

function previewFor(text: string) {
  return collectAssistantCitations(text)[0]?.citation.text ?? text;
}

function citationText(item: Citation, body: string) {
  const { input } = item;
  return [
    input.cwd +
      "/" +
      input.path +
      " L" +
      input.startLine +
      "–" +
      (input.startLine + input.lines.length - 1) +
      " · " +
      input.side +
      " @ " +
      item.revision,
    body,
  ].join("\n");
}

function citationSourceFromOrigin(origin: PersistedOrigin): Citation["source"] {
  if (origin.kind === "segment") {
    return {
      start: origin.start,
      end: origin.end,
      sha: origin.sha,
      author: "",
      time: 0,
      title: "",
    };
  }
  return {
    runId: RunId.make(origin.runId),
    threadId: ThreadId.make(origin.threadId),
    ...(origin.kind === "message" ? { messageId: MessageId.make(origin.messageId) } : {}),
  };
}

function citationFromRecord(
  record: StoredProvenanceQuote,
  lines: string[],
  sourceSession: string,
  ownerEnvironmentId: EnvironmentId,
  ownerSession: string,
): Citation {
  const origin: CitationOrigin =
    record.origin.kind === "segment"
      ? record.origin
      : record.origin.kind === "turn"
        ? {
            kind: "turn",
            threadId: ThreadId.make(record.origin.threadId),
            runId: RunId.make(record.origin.runId),
          }
        : {
            kind: "message",
            threadId: ThreadId.make(record.origin.threadId),
            runId: RunId.make(record.origin.runId),
            messageId: MessageId.make(record.origin.messageId),
          };
  return {
    ref: scopeThreadRef(
      EnvironmentId.make(record.sourceEnvironmentId),
      ThreadId.make(record.sourceThreadId),
    ),
    repositoryPath: record.repositoryPath,
    session: sourceSession,
    input: recordInput(record, lines),
    revision: record.revision,
    source: citationSourceFromOrigin(record.origin),
    digest: record.digest,
    preview: "",
    text: "",
    owner: scopeThreadRef(ownerEnvironmentId, ThreadId.make(record.ownerThreadId)),
    ownerSession,
    origin,
    linesDigest: record.linesDigest,
    lineCount: record.lineCount,
  };
}

function unavailableCitationFromRecord(
  record: StoredProvenanceQuote,
  sourceSession: string,
  ownerEnvironmentId: EnvironmentId,
  ownerSession: string,
): Citation {
  const base = citationFromRecord(record, [], sourceSession, ownerEnvironmentId, ownerSession);
  return { ...sanitizedCitation(base), input: { ...base.input, lines: [] } };
}

function buildCitationFromResult(
  item: Citation,
  result: CodeProvenanceResult,
  labels: ProvenanceQuoteLabels,
): Citation | null {
  const verifiedLines = verifiedCitationLines(item, result);
  if (verifiedLines === null) return null;
  const withLines = (patch: Partial<Citation>): Citation => {
    const digest = citationLinesDigest(item) ?? provenanceLinesFingerprint(verifiedLines);
    return {
      ...item,
      unavailable: false,
      input: citationInputWithLines(item, verifiedLines),
      linesDigest: digest,
      lineCount: verifiedLines.length,
      ...patch,
    };
  };
  const origin = item.origin;
  if (!origin) return matchesSource(item, result) ? withLines({}) : null;
  if (origin.kind === "summary") {
    const turn = result.turns.find(
      (candidate) =>
        candidate.threadId === origin.threadId &&
        candidate.runId === origin.runId &&
        evidenceDigest(candidate) === item.digest,
    );
    return turn ? withLines({}) : null;
  }
  if (origin.kind === "segment") {
    const segment = result.segments.find(
      (candidate) =>
        candidate.start === origin.start &&
        candidate.end === origin.end &&
        candidate.sha === origin.sha &&
        evidenceDigest(candidate) === item.digest,
    );
    if (!segment) return null;
    const startIndex = segment.start - item.input.startLine;
    const endIndex = segment.end - item.input.startLine;
    if (startIndex < 0 || endIndex < startIndex || endIndex >= verifiedLines.length) return null;
    const range = "L" + segment.start + (segment.start === segment.end ? "" : "–" + segment.end);
    const body =
      [range, segment.sha ?? labels.uncommitted, segment.title, segment.author].join(" ") +
      "\n" +
      verifiedLines.slice(startIndex, endIndex + 1).join("\n");
    const rebuilt = withLines({ source: segment });
    return {
      ...rebuilt,
      text: citationText(rebuilt, body),
      preview: previewFor(body),
    };
  }
  const turn = result.turns.find(
    (candidate) =>
      candidate.threadId === origin.threadId &&
      candidate.runId === origin.runId &&
      evidenceDigest(candidate) === item.digest,
  );
  if (!turn) return null;
  const candidate = labels.candidate(turn);
  if (origin.kind === "turn") {
    const body = candidate + " · " + turn.threadId + "/" + turn.runId + "\n" + turn.patch;
    const rebuilt = withLines({
      source: { runId: turn.runId, threadId: turn.threadId },
    });
    return {
      ...rebuilt,
      text: citationText(rebuilt, body),
      preview: previewFor(body),
    };
  }
  const message = turn.messages.find(
    (candidateMessage) => candidateMessage.id === origin.messageId,
  );
  if (!message) return null;
  const citation = {
    version: 1 as const,
    ...scopeThreadRef(item.ref.environmentId, turn.threadId),
    messageId: message.id,
    text: message.text,
    start: 0,
    end: message.text.length,
    prefix: "",
    suffix: "",
  };
  const payload =
    message.role === "assistant"
      ? serializeAssistantCitation(citation)
      : turn.threadId + "/" + message.id + "\n" + message.text;
  const body = candidate + " · " + message.role + "\n" + payload;
  const rebuilt = withLines({
    source: {
      runId: turn.runId,
      threadId: turn.threadId,
      messageId: MessageId.make(origin.messageId),
    },
  });
  return {
    ...rebuilt,
    text: citationText(rebuilt, body),
    preview: previewFor(body),
  };
}

function readStoredForThread(
  ownerEnvironmentId: EnvironmentId,
  ownerThreadId: ThreadId,
  ownerSession: string,
) {
  return readStoredProvenanceQuotes(String(ownerEnvironmentId), ownerSession).filter(
    (record) => record.ownerThreadId === String(ownerThreadId),
  );
}

function removeStoredRecords(
  ownerEnvironmentId: EnvironmentId,
  ownerThreadId: ThreadId,
  ownerSession: string,
  keys: ReadonlySet<string>,
): void {
  if (keys.size === 0) return;
  const remaining = readStoredForThread(ownerEnvironmentId, ownerThreadId, ownerSession).filter(
    (record) => !keys.has(storedQuoteIdentityKey(record)),
  );
  writeStoredProvenanceQuotes(
    String(ownerEnvironmentId),
    ownerSession,
    String(ownerThreadId),
    remaining,
  );
}

function recordStillStored(
  ownerEnvironmentId: EnvironmentId,
  ownerThreadId: ThreadId,
  ownerSession: string,
  key: string,
): boolean {
  return readStoredForThread(ownerEnvironmentId, ownerThreadId, ownerSession).some(
    (record) => storedQuoteIdentityKey(record) === key,
  );
}

type ReconcileQuotesInput = {
  readonly thread: ScopedThreadRef;
  readonly ownerSession: string;
  readonly io: ProvenanceQuoteIO;
  readonly labels: ProvenanceQuoteLabels;
  readonly signal: AbortSignal;
};

/**
 * Re-checks draft citations against the current source and session permissions. Stored records
 * are only rebuilt after the server confirms the same revision and evidence fingerprints; cached
 * summaries are never restored or regenerated here.
 */
export async function reconcileProvenanceQuotes(input: ReconcileQuotesInput): Promise<void> {
  const { thread, ownerSession, io, labels, signal } = input;
  if (!provenanceEnabled() || signal.aborted) return;
  const ownerKey = scopedThreadKey(thread);
  const ownerBefore = readSessionSnapshot(thread.environmentId);
  if (ownerBefore.kind !== "ready" || ownerBefore.sessionId !== ownerSession) return;
  const clearGeneration = quoteClearGeneration(ownerKey);
  const invalidated = () => signal.aborted || quoteClearGeneration(ownerKey) !== clearGeneration;
  pruneStaleSummaries();

  const liveUnavailable = new Set<string>();
  let quotes = useProvenance.getState().quotes[ownerKey] ?? [];
  const foreignScopes = new Map<string, OwnerScope>();
  for (const item of quotes) {
    if (item.ownerSession === undefined || item.ownerSession === ownerSession) continue;
    const scope = ownerScopeOfCitation(item);
    if (!scope) continue;
    foreignScopes.set(
      provenanceScopeFingerprint(String(scope.environmentId), scope.session),
      scope,
    );
  }
  if (foreignScopes.size > 0) {
    commitQuotes(
      ownerKey,
      (previous) =>
        previous.filter(
          (item) => item.ownerSession === undefined || item.ownerSession === ownerSession,
        ),
      { sync: false },
    );
    for (const scope of foreignScopes.values()) {
      clearStoredProvenanceQuotes(String(scope.environmentId), scope.session);
    }
    forgetSummaries();
    quotes = useProvenance.getState().quotes[ownerKey] ?? [];
  }

  // Revalidate every live citation from its current source. A denied scope or a changed auth
  // session clears its content and persisted locator; a transient failure leaves it for retry.
  for (const item of quotes) {
    if (invalidated()) return;
    if (item.unavailable) {
      const key = citationIdentityKey(item);
      if (key) liveUnavailable.add(key);
      continue;
    }
    const sourceBefore = readSessionSnapshot(item.ref.environmentId);
    if (sourceBefore.kind !== "ready") continue;
    const history = citationNeedsHistory(item);
    const denied =
      sourceBefore.sessionId === null ||
      sourceBefore.sessionId !== item.session ||
      !sourceBefore.files ||
      (history && !sourceBefore.history);
    if (denied) {
      const key = citationIdentityKey(item);
      if (key) liveUnavailable.add(key);
      commitQuotes(ownerKey, (previous) =>
        previous.map((candidate) =>
          candidate === item ? trackRecovered(sanitizedCitation(candidate), candidate) : candidate,
        ),
      );
      forgetSummaries(item.ref.environmentId);
      continue;
    }
    const requestInput = citationRequestInput(item);
    if (requestInput === null) {
      const key = citationIdentityKey(item);
      if (key) liveUnavailable.add(key);
      commitQuotes(ownerKey, (previous) =>
        previous.map((candidate) =>
          candidate === item ? trackRecovered(sanitizedCitation(candidate), candidate) : candidate,
        ),
      );
      forgetSummaries(item.ref.environmentId);
      continue;
    }
    const shellBefore = readShell(item.ref);
    const response = await io.requestProvenance(
      { environmentId: item.ref.environmentId, input: requestInput },
      { signal },
    );
    if (invalidated()) return;
    const sourceAfter = readSessionSnapshot(item.ref.environmentId);
    const ownerAfter = readSessionSnapshot(thread.environmentId);
    const shellAfter = readShell(item.ref);
    if (
      sourceAfter.kind !== "ready" ||
      sourceAfter.sessionId !== item.session ||
      !sourceAfter.files ||
      (history && !sourceAfter.history) ||
      ownerAfter.kind !== "ready" ||
      ownerAfter.sessionId !== ownerSession ||
      shellBefore.generation !== shellAfter.generation ||
      lastRemoval(item, shellBefore) !== lastRemoval(item, shellAfter) ||
      !provenanceEnabled()
    ) {
      continue;
    }
    if (response._tag !== "Success") continue;
    const rebuilt = buildCitationFromResult(item, response.value, labels);
    if (rebuilt === null) {
      const key = citationIdentityKey(item);
      if (key) liveUnavailable.add(key);
      commitQuotes(ownerKey, (previous) =>
        previous.map((candidate) =>
          candidate === item ? trackRecovered(sanitizedCitation(candidate), candidate) : candidate,
        ),
      );
      forgetSummaries(item.ref.environmentId);
      continue;
    }
    if (rebuilt !== item) {
      trackRecovered(rebuilt, item);
      commitQuotes(ownerKey, (previous) =>
        previous.map((candidate) => (candidate === item ? rebuilt : candidate)),
      );
    }
  }

  if (invalidated()) return;
  const existingKeys = new Set<string>();
  for (const item of useProvenance.getState().quotes[ownerKey] ?? []) {
    if (item.unavailable) continue;
    const key = citationIdentityKey(item);
    if (key) existingKeys.add(key);
  }

  const stored = readStoredForThread(thread.environmentId, thread.threadId, ownerSession);
  const dropped = new Set<string>();
  const addUnavailable = (record: StoredProvenanceQuote, sourceSession: string) => {
    const key = storedQuoteIdentityKey(record);
    if (existingKeys.has(key) || liveUnavailable.has(key)) return;
    const placeholder = trackRecovered(
      unavailableCitationFromRecord(record, sourceSession, thread.environmentId, ownerSession),
    );
    commitQuotes(ownerKey, (previous) => {
      if (previous.some((item) => citationIdentityKey(item) === key)) return previous;
      return [...previous, placeholder];
    });
    liveUnavailable.add(key);
  };

  for (const record of stored) {
    if (invalidated()) return;
    const recordKey = storedQuoteIdentityKey(record);
    if (existingKeys.has(recordKey)) continue;
    if (liveUnavailable.has(recordKey)) {
      dropped.add(recordKey);
      continue;
    }
    const sourceSnap = readSessionSnapshot(EnvironmentId.make(record.sourceEnvironmentId));
    if (sourceSnap.kind !== "ready") continue;
    if (
      sourceSnap.sessionId === null ||
      provenanceScopeFingerprint(record.sourceEnvironmentId, sourceSnap.sessionId) !==
        record.sourceScope
    ) {
      // Another auth session owns this source; never reveal or keep its citation in this one.
      dropped.add(recordKey);
      continue;
    }
    const history = recordNeedsHistory(record);
    if (!sourceSnap.files || (history && !sourceSnap.history)) {
      dropped.add(recordKey);
      forgetSummaries(EnvironmentId.make(record.sourceEnvironmentId));
      if (recordStillStored(thread.environmentId, thread.threadId, ownerSession, recordKey)) {
        addUnavailable(record, sourceSnap.sessionId);
      }
      continue;
    }
    const base = citationFromRecord(
      record,
      Array.from({ length: record.lineCount }, () => ""),
      sourceSnap.sessionId,
      thread.environmentId,
      ownerSession,
    );
    const requestInput = citationRequestInput(base);
    if (requestInput === null) {
      dropped.add(recordKey);
      forgetSummaries(EnvironmentId.make(record.sourceEnvironmentId));
      if (recordStillStored(thread.environmentId, thread.threadId, ownerSession, recordKey)) {
        addUnavailable(record, sourceSnap.sessionId);
      }
      continue;
    }
    const sourceEnvironmentId = base.ref.environmentId;
    const shellBefore = readShell(base.ref);
    const response = await io.requestProvenance(
      { environmentId: sourceEnvironmentId, input: requestInput },
      { signal },
    );
    if (invalidated()) return;
    if (response._tag !== "Success") continue;
    const sourceAfter = readSessionSnapshot(sourceEnvironmentId);
    const ownerAfter = readSessionSnapshot(thread.environmentId);
    const shellAfter = readShell(base.ref);
    if (
      sourceAfter.kind !== "ready" ||
      sourceAfter.sessionId !== sourceSnap.sessionId ||
      !sourceAfter.files ||
      (history && !sourceAfter.history) ||
      ownerAfter.kind !== "ready" ||
      ownerAfter.sessionId !== ownerSession ||
      shellBefore.generation !== shellAfter.generation ||
      lastRemoval(base, shellBefore) !== lastRemoval(base, shellAfter) ||
      !provenanceEnabled() ||
      !recordStillStored(thread.environmentId, thread.threadId, ownerSession, recordKey)
    ) {
      continue;
    }
    const built = buildCitationFromResult(base, response.value, labels);
    if (built === null) {
      dropped.add(recordKey);
      forgetSummaries(sourceEnvironmentId);
      if (recordStillStored(thread.environmentId, thread.threadId, ownerSession, recordKey)) {
        addUnavailable(record, sourceAfter.sessionId);
      }
      continue;
    }
    trackRecovered(built);
    commitQuotes(ownerKey, (previous) => {
      if (previous.some((item) => citationIdentityKey(item) === recordKey)) return previous;
      return [...previous, built];
    });
  }

  if (dropped.size > 0) {
    removeStoredRecords(thread.environmentId, thread.threadId, ownerSession, dropped);
  }
}
