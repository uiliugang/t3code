import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { botLaneThreadIdFor, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useState } from "react";

import { useThreadPopout } from "../../threadPopoutStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BotLaneContractBar } from "./BotLaneContractBar";

export function BotLaneView({
  environmentId,
  targetThreadId,
  laneExists,
  onBack,
  onOverviewChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetThreadId: ThreadId;
  readonly laneExists: boolean;
  readonly onBack: () => void;
  readonly onOverviewChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const laneThreadId = botLaneThreadIdFor(targetThreadId);
  const canEnsure = useAtomValue(serverEnvironment.botLaneEnsure.permissionAtom(environmentId));
  const ensureLane = useAtomCommand(serverEnvironment.botLaneEnsure, { reportFailure: false });
  // A just-ensured lane belongs to the target it was started for; switching targets must never
  // reuse the previous slot's thread id.
  const [ensuredState, setEnsuredState] = useState<{
    readonly forTargetThreadId: ThreadId;
    readonly laneThreadId: ThreadId;
  } | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const laneReadAtom = serverEnvironment.botLaneRead({
    environmentId,
    input: { threadId: targetThreadId },
  });
  const refreshLaneContract = useAtomRefresh(laneReadAtom);
  const ensuredLaneThreadId =
    ensuredState !== null && ensuredState.forTargetThreadId === targetThreadId
      ? ensuredState.laneThreadId
      : null;
  const laneThreadRef = scopeThreadRef(environmentId, laneThreadId);
  const laneShell = useQuietThreadShell(laneThreadRef);
  const lanePoppedOut = useThreadPopout(laneThreadRef) !== undefined;
  const activeLaneThreadId =
    ensuredLaneThreadId ??
    (laneExists ||
    lanePoppedOut ||
    (laneShell !== null && laneShell.deletedAt == null && laneShell.archivedAt === null)
      ? laneThreadId
      : null);
  const activeLaneThreadRef =
    activeLaneThreadId !== null ? scopeThreadRef(environmentId, activeLaneThreadId) : null;
  const poppedOut = useThreadPopout(activeLaneThreadRef) !== undefined;
  // Once a lane is active the contract bar subscribes to the same atom; skip a second subscription.
  const laneQuery = useEnvironmentQuery(activeLaneThreadId === null ? laneReadAtom : null);

  const startLane = async () => {
    if (!canEnsure || busy) return;
    const prompt = draft.trim();
    setBusy(true);
    const result = await ensureLane({
      environmentId,
      input: { targetThreadId, ...(prompt.length > 0 ? { prompt } : {}) },
    });
    setBusy(false);
    if (result._tag === "Success") {
      // Show the contract the server just wrote instead of waiting for the next poll.
      refreshLaneContract();
      setEnsuredState({
        forTargetThreadId: targetThreadId,
        laneThreadId: result.value.laneThreadId,
      });
      setDraft("");
      onOverviewChanged();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not start supervision lane`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const openTargetThread = () => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, targetThreadId)),
    });
  };

  const backButton = (
    <Button size="xs" variant="ghost" onClick={onBack}>
      <ArrowLeftIcon aria-hidden strokeWidth={1.5} />
      {gt`Router`}
    </Button>
  );

  if (activeLaneThreadId !== null && activeLaneThreadRef !== null) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <BotLaneContractBar
          environmentId={environmentId}
          targetThreadId={targetThreadId}
          onOpenTargetThread={openTargetThread}
        />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {poppedOut ? (
            <PoppedOutThreadState threadRef={activeLaneThreadRef} />
          ) : (
            <ChatView
              key={`lane:${environmentId}:${activeLaneThreadId}`}
              environmentId={environmentId}
              threadId={activeLaneThreadId}
              routeKind="server"
              botPage
              botHeaderAddon={backButton}
            />
          )}
        </div>
      </div>
    );
  }

  const errorMessage = laneQuery.error;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border/60 px-4 py-2 md:px-6">
        {backButton}
        <span className="text-xs text-muted-foreground">
          {gt`This supervision lane has not started yet.`}
        </span>
      </div>
      <div className="flex flex-1 items-center justify-center px-6">
        <div className="w-full max-w-lg">
          <p className="text-sm text-foreground">
            {gt`Give the lane its first instruction to open a clean single-thread timeline bound to this task.`}
          </p>
          {errorMessage !== null ? (
            <p className="mt-2 text-sm text-destructive-foreground">{errorMessage}</p>
          ) : null}
          <div className="mt-4 flex items-center gap-2">
            <Input
              value={draft}
              placeholder={gt`First instruction for the lane…`}
              aria-label={gt`First instruction`}
              disabled={busy || !canEnsure}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void startLane();
                }
              }}
            />
            <Button size="sm" disabled={busy || !canEnsure} onClick={() => void startLane()}>
              {busy ? <Spinner size="xs" /> : null}
              {gt`Start lane`}
            </Button>
          </div>
          {!canEnsure ? (
            <p className="mt-2 text-2xs text-muted-foreground">
              {gt`This connection cannot start a supervision lane.`}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
