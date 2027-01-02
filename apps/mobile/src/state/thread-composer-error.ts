import { Atom } from "effect/reactivity";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, type M } from "gt-react-native";

import { appAtomRegistry } from "./atom-registry";

interface ThreadComposerError {
  readonly message: string;
  readonly messageId: string | null;
  readonly blockedByBackgroundWork: boolean;
}

/** Draining can fail after navigation away; retain errors per thread until dismissed, retried, or delivered. */
export const threadComposerErrorsAtom = Atom.make<Readonly<Record<string, ThreadComposerError>>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("mobile:thread-composer-errors"));

export function setThreadComposerError(
  threadKey: string,
  message: string,
  messageId: string | null = null,
  blockedByBackgroundWork = false,
): void {
  appAtomRegistry.set(threadComposerErrorsAtom, {
    ...appAtomRegistry.get(threadComposerErrorsAtom),
    [threadKey]: { message, messageId, blockedByBackgroundWork },
  });
}

export function clearThreadComposerError(threadKey: string, messageId?: string): void {
  const current = appAtomRegistry.get(threadComposerErrorsAtom);
  const error = current[threadKey];
  if (!error || (messageId !== undefined && error.messageId !== messageId)) {
    return;
  }
  const next = { ...current };
  delete next[threadKey];
  appAtomRegistry.set(threadComposerErrorsAtom, next);
}

const exhaustedBudget = msg("Task budget exhausted. Add budget to continue.");
const budgetFailures: readonly string[] = [
  exhaustedBudget,
  msg("This task has ended."),
  msg("Task subagent limit reached."),
  msg("Task automatic retry limit reached."),
  msg("Cannot verify the parent task budget."),
  msg("Parent task budget exhausted."),
];

// Composer errors are resolved by ThreadDetailScreen at render time. Queue actions
// show an immediate dialog and must resolve server budget messages here.
export function threadCommandErrorMessage(error: unknown, m: M) {
  const message = errorDisplayMessage(error, m);
  return message && budgetFailures.includes(message) ? m(message) : message;
}

export function clearExhaustedBudgetError(threadKey: string): void {
  const error = appAtomRegistry.get(threadComposerErrorsAtom)[threadKey];
  if (error?.message === exhaustedBudget) {
    clearThreadComposerError(threadKey);
  }
}

export function clearThreadComposerErrorsForEnvironment(environmentId: string): void {
  const current = appAtomRegistry.get(threadComposerErrorsAtom);
  const prefix = `${environmentId}:`;
  const keys = Object.keys(current).filter((key) => key.startsWith(prefix));
  if (keys.length === 0) {
    return;
  }
  const next = { ...current };
  for (const key of keys) {
    delete next[key];
  }
  appAtomRegistry.set(threadComposerErrorsAtom, next);
}
