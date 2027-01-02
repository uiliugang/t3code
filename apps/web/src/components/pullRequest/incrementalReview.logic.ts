import type { PullRequestReviewProgress, PullRequestReviewSaveResult } from "@t3tools/contracts";

export interface ReviewScope {
  readonly base: string;
  readonly identity: string | null;
}

export interface ReviewProgressState {
  readonly key: string;
  readonly progress: PullRequestReviewProgress | null;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly retry?: { readonly sha: string; readonly review: boolean } | undefined;
}

export interface ReviewProgressReceipt {
  readonly key: string;
  readonly checkpoint: PullRequestReviewProgress | null;
  readonly sha: string | undefined;
  readonly result: PullRequestReviewSaveResult | undefined;
  readonly review: boolean;
}

export type ReviewReceiptOutcome = "ignore" | "saved" | "conflict" | "failed" | "unverified";

/** A manual range does not depend on progress; adopt its identity once loaded so later switches clear it. */
export function nextReviewScope(
  scope: ReviewScope | null,
  base: string,
  identity: string | null,
  blocked = false,
): ReviewScope | null {
  if (scope === null || blocked || scope.base !== base) return null;
  if (scope.identity === null) return identity === null ? scope : { base, identity };
  return scope.identity === identity ? scope : null;
}

export function reconcileReviewProgress(
  previous: ReviewProgressState,
  key: string,
  progress: PullRequestReviewProgress | null,
): ReviewProgressState {
  if (previous.key !== key) return previous;
  const current = previous.progress;
  if (
    progress !== null &&
    current !== null &&
    progress.accountId === current.accountId &&
    progress.epoch === current.epoch &&
    current.revision > progress.revision
  )
    return previous;
  const keepRetry =
    progress !== null &&
    current !== null &&
    progress.accountId === current.accountId &&
    progress.epoch === current.epoch &&
    progress.revision === current.revision;
  return {
    ...previous,
    loading: false,
    progress,
    retry: keepRetry ? previous.retry : undefined,
  };
}

export function settleReviewReceipt(
  previous: ReviewProgressState,
  receipt: ReviewProgressReceipt,
): { readonly state: ReviewProgressState; readonly outcome: ReviewReceiptOutcome } {
  if (previous.key !== receipt.key) return { state: previous, outcome: "ignore" };
  const checkpoint = receipt.checkpoint;
  if (checkpoint === null) return { state: previous, outcome: "unverified" };
  const current = previous.progress;
  if (
    current === null ||
    current.accountId !== checkpoint.accountId ||
    current.epoch !== checkpoint.epoch ||
    current.revision !== checkpoint.revision
  )
    return { state: previous, outcome: "ignore" };
  if (!receipt.sha || receipt.result === undefined || receipt.result === "unverified")
    return { state: previous, outcome: "unverified" };
  if (receipt.result === "conflict")
    return { state: { ...previous, retry: undefined }, outcome: "conflict" };
  if (receipt.result === "failed")
    return {
      state: {
        ...previous,
        retry: { sha: receipt.sha, review: receipt.review },
      },
      outcome: "failed",
    };
  return {
    state: {
      ...previous,
      progress: { ...current, sha: receipt.sha, revision: current.revision + 1 },
      retry: undefined,
    },
    outcome: "saved",
  };
}
