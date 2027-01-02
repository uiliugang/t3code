import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PullRequestDetailView,
  PullRequestRef,
  PullRequestReviewSaveResult,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { createContext, use, useEffect, useRef, useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  reconcileReviewProgress,
  settleReviewReceipt,
  type ReviewProgressState,
} from "./incrementalReview.logic";

export const IncrementalReviewContext =
  createContext<ReturnType<typeof useIncrementalReview>>(null);

export function useIncrementalReview(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  detail: PullRequestDetailView | null,
  refreshToken: number,
  denied: boolean,
) {
  const enabled = useEnvironmentSettings(
    environmentId,
    (settings) => settings.incrementalPrReviewEnabled,
  );
  const registry = use(RegistryContext);
  const gt = useGT();
  const [refresh, setRefresh] = useState(0);
  const key =
    enabled && detail && !denied
      ? JSON.stringify([
          environmentId,
          reference.projectId,
          detail.provider,
          reference.host,
          reference.target,
          reference.repository,
          reference.number,
          reference.expectedAccountId,
          detail.viewer,
        ])
      : "";
  const available = !!key && detail?.capabilities.compareCommits === true;
  const [state, setState] = useState<ReviewProgressState>({
    key,
    progress: null,
    loading: available,
    saving: false,
  });
  const stateRef = useRef(state);
  const enabledRef = useRef(enabled);
  const keyRef = useRef(key);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep async progress receipts bound to the latest scope after commit
  useEffect(() => {
    stateRef.current = state;
    enabledRef.current = enabled;
    keyRef.current = key;
  }, [state, enabled, key]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps late receipts from touching another screen after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  if (state.key !== key) {
    setState({ key, progress: null, loading: available, saving: false });
  }
  const refreshLabel = `incremental-review:${refreshToken}:${refresh}:${detail?.updatedAt ?? ""}`;
  const viewer = detail?.viewer;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read fresh, account-bound progress without persisting user data in the query cache
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      pullRequestEnvironment.reviewProgress,
      {
        environmentId,
        input: reference,
      },
      { reportFailure: false, signal: controller.signal, label: refreshLabel },
    ).then((result) => {
      if (controller.signal.aborted) return;
      const progress =
        result._tag === "Success" &&
        (!viewer || viewer.toLowerCase() === result.value.viewer.toLowerCase())
          ? result.value
          : null;
      setState((previous) => reconcileReviewProgress(previous, key, progress));
    });
    return () => controller.abort();
  }, [registry, available, environmentId, reference, key, viewer, refreshLabel]);

  if (!enabled || !detail) return null;
  const progress = state.key === key ? state.progress : null;
  const accountRef =
    progress && detail.provider === "github"
      ? {
          ...reference,
          host: progress.host,
          expectedAccountId: progress.accountId,
        }
      : reference;
  const complete = (
    sha: string | undefined,
    result: PullRequestReviewSaveResult | undefined,
    review: boolean,
  ) => {
    if (!available || !enabledRef.current || !mountedRef.current || keyRef.current !== key) return;
    const receipt = { key, checkpoint: progress, sha, result, review };
    const { outcome } = settleReviewReceipt(stateRef.current, receipt);
    if (outcome === "ignore") return;
    if (outcome === "unverified") {
      toastManager.add({
        type: "warning",
        title: gt`Could not verify the review target or account. Progress was not updated.`,
      });
      setRefresh((n) => n + 1);
      return;
    }
    if (outcome === "conflict") {
      toastManager.add({
        type: "warning",
        title: gt`Review progress changed elsewhere. Reloading the saved version.`,
      });
      setRefresh((n) => n + 1);
    } else if (outcome === "failed") {
      toastManager.add({
        type: "warning",
        title: review
          ? gt`Review submitted. Progress could not be saved. Retry from the Code tab.`
          : gt`Progress could not be saved.`,
      });
    }
    setState((previous) => settleReviewReceipt(previous, receipt).state);
  };
  const mark = async (sha: string, retry = false) => {
    if (!progress || state.saving) return;
    const previous = progress.sha;
    if (!retry && previous && previous !== sha) {
      const index = (oid: string) => detail.commits.findIndex((commit) => commit.oid === oid);
      if (
        (index(previous) === -1 || index(sha) < index(previous)) &&
        !(await requestConfirmDialog(
          gt`Replace your saved review of ${{ previous }} with ${{ sha }}?`,
        ))
      )
        return;
    }
    setState((old) => (old.key === key ? { ...old, saving: true } : old));
    const result = await runAtomCommand(
      registry,
      pullRequestEnvironment.markReviewed,
      {
        environmentId,
        input: { ...accountRef, checkpoint: progress, sha },
      },
      { reportFailure: false },
    );
    setState((old) => (old.key === key ? { ...old, saving: false } : old));
    complete(
      sha,
      result._tag === "Success" ? result.value : "failed",
      retry && !!state.retry?.review,
    );
  };
  return {
    ...state,
    key,
    progress,
    accountRef,
    complete,
    mark,
    denied,
    reload: () => setRefresh((n) => n + 1),
    reviewInput: progress ? { ...accountRef, recordReview: progress } : {},
  };
}

export function ReviewProgressBar({
  sha,
  environmentId,
}: {
  sha: string | undefined;
  environmentId: EnvironmentId;
}) {
  const session = use(IncrementalReviewContext);
  const gt = useGT();
  const allowed = useAtomValue(pullRequestEnvironment.markReviewed.permissionAtom(environmentId));
  if (!session) return null;
  const { progress, saving, retry } = session;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 px-4 py-1 text-xs text-muted-foreground">
      {session.loading ? (
        gt`Checking review progress…`
      ) : !progress ? (
        <>
          {gt`Cannot verify a personal hosting account. Progress is unavailable.`}
          <Button size="xs" variant="ghost" onClick={session.reload}>{gt`Retry`}</Button>
        </>
      ) : (
        <>
          {progress.sha ? (
            <SharedTooltipTrigger render={<span className="font-mono" />} label={progress.sha}>
              {gt`Reviewed through ${{ sha: progress.sha.slice(0, 9) }}`}
            </SharedTooltipTrigger>
          ) : (
            gt`No review recorded yet`
          )}
          {sha && allowed ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={saving || progress.sha === sha}
                  onClick={() => void session.mark(sha)}
                />
              }
              label={sha}
            >
              {gt`Mark reviewed through ${{ sha: sha.slice(0, 9) }}`}
            </SharedTooltipTrigger>
          ) : null}
          {retry && allowed ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={saving}
              onClick={() => void session.mark(retry.sha, true)}
            >
              {gt`Retry saving progress for ${{ sha: retry.sha.slice(0, 9) }}`}
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}
