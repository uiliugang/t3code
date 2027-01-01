import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type AuthSessionState,
  type CodeProvenanceResult,
  type ComposerContextRecord,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  codeProvenanceCitationAccessAllowed,
  codeProvenanceCitationLocator,
  codeProvenanceCitationMatches,
  parseCodeProvenanceCitationHref,
  type CodeProvenanceCitationLocator,
} from "@t3tools/shared/codeProvenanceCitations";
import type { AsyncResult } from "effect/reactivity";

export type CodeProvenanceCitationJumpTarget =
  | {
      readonly kind: "turn-review";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly turnCount: number;
      readonly path: string;
    }
  | {
      readonly kind: "file";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly path: string;
      readonly line: number;
    };

/** A revalidating session keeps its previous id; only a settled success counts as current access. */
export function codeProvenanceCitationSessionAllowed(
  locator: CodeProvenanceCitationLocator,
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
): boolean {
  if (result.waiting || result._tag !== "Success") return false;
  const session = result.value;
  return codeProvenanceCitationAccessAllowed(locator, {
    sessionId: session.sessionId ?? null,
    filesRead: sessionGrantsScope(session, AuthFilesystemReadScope),
    historyRead: sessionGrantsScope(session, AuthOrchestrationReadScope),
  });
}

/** Sources may come from this message's environment or one it links to, never an unrelated one. */
export function codeProvenanceCitationEnvironmentAllowed(
  locator: CodeProvenanceCitationLocator,
  environmentId: EnvironmentId,
  linkedEnvironments: ReadonlyMap<EnvironmentId, string>,
): boolean {
  return locator.environmentId === environmentId || linkedEnvironments.has(locator.environmentId);
}

export function codeProvenanceCitationJumpTarget(
  locator: CodeProvenanceCitationLocator,
  result: CodeProvenanceResult,
): CodeProvenanceCitationJumpTarget | null {
  if (!codeProvenanceCitationMatches(locator, result)) return null;
  const source = locator.source;
  if (source.kind === "turn") {
    const turn = result.turns.find(
      (candidate) => candidate.threadId === source.threadId && candidate.runId === source.runId,
    );
    return turn
      ? {
          kind: "turn-review",
          environmentId: locator.environmentId,
          threadId: turn.threadId,
          turnCount: turn.ordinal,
          path: locator.input.path,
        }
      : null;
  }
  const version = locator.input.version;
  if (version.kind === "turn") {
    const turn = result.turns.find(
      (candidate) => candidate.threadId === version.threadId && candidate.runId === version.runId,
    );
    return turn
      ? {
          kind: "turn-review",
          environmentId: locator.environmentId,
          threadId: turn.threadId,
          turnCount: turn.ordinal,
          path: locator.input.path,
        }
      : null;
  }
  const worktreeSelection =
    locator.input.version.kind === "workspace" ||
    (locator.input.version.kind === "working-tree" && locator.input.side !== "old") ||
    (locator.input.version.kind === "branch-range" && locator.input.side === "new");
  if (worktreeSelection) {
    return {
      kind: "file",
      environmentId: locator.environmentId,
      threadId: locator.threadId,
      path: locator.input.path,
      line: locator.input.startLine,
    };
  }
  return null;
}

export function codeProvenanceCitationFromMessage(
  records: ReadonlyArray<ComposerContextRecord> | undefined,
  href: string,
): { readonly contextId: string; readonly locator: CodeProvenanceCitationLocator | null } | null {
  const contextId = parseCodeProvenanceCitationHref(href);
  if (contextId === null) return null;
  const record = records?.find((candidate) => candidate.contextId === contextId);
  return { contextId, locator: codeProvenanceCitationLocator(record) };
}

export function codeProvenanceCitationLastRemoval(
  locator: CodeProvenanceCitationLocator,
  shell: { readonly removedAt: ReadonlyMap<ThreadId, number> },
): number {
  const removed = (threadId: ThreadId) => shell.removedAt.get(threadId) ?? 0;
  let latest = removed(locator.threadId);
  if (locator.input.version.kind === "turn") {
    latest = Math.max(latest, removed(locator.input.version.threadId));
  }
  if (locator.source.kind === "turn") {
    latest = Math.max(latest, removed(locator.source.threadId));
  }
  return latest;
}
