import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_BOT_ICON,
  effectiveBotName,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, MonitorIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { isElectron } from "../../env";
import { m } from "../../i18n/messages";
import { listBotTargets, resolveBotTarget } from "../../lib/bot";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { BotPetIcon } from "./BotPetIcon";

export function BotPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const routeEnvironmentId = useSearch({
    from: "/_chat/bot",
    select: (search) => search.env ?? null,
  });
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const serverConfigs = useServerConfigs();

  const botTargets = listBotTargets({ connectedEnvironmentIds, serverConfigs });
  const resolvedTarget = resolveBotTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: routeEnvironmentId ?? primaryEnvironmentId,
  });

  if (resolvedTarget === null) {
    return (
      <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <Empty className="flex-1">
          <EmptyHeader className="max-w-md">
            <div className="mb-2 flex justify-center text-muted-foreground">
              <BotPetIcon icon={DEFAULT_BOT_ICON} iconClassName="size-8" />
            </div>
            <EmptyTitle>{gt`Bot is turned off`}</EmptyTitle>
            <EmptyDescription>
              <T>
                Enable Bot in Labs settings to coordinate threads, pull requests, and custom
                workflows from one persistent assistant.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/settings/labs" hash="bot-beta" />} size="sm">
              {gt`Open Labs settings`}
            </Button>
          </EmptyContent>
        </Empty>
      </SidebarInset>
    );
  }

  const targetEnvironmentLabel =
    environments.find((env) => env.environmentId === resolvedTarget.environmentId)?.label ??
    resolvedTarget.environmentId;
  const environmentSelector =
    botTargets.length > 1 ? (
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="shrink-0 [-webkit-app-region:no-drag]"
            />
          }
        >
          <MonitorIcon />
          <span className="max-w-32 truncate">{targetEnvironmentLabel}</span>
          <ChevronDownIcon className="text-muted-foreground" />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup value={resolvedTarget.environmentId}>
            {botTargets.map((candidate) => {
              const label =
                environments.find((env) => env.environmentId === candidate.environmentId)?.label ??
                candidate.environmentId;
              return (
                <MenuRadioItem
                  key={candidate.environmentId}
                  value={candidate.environmentId}
                  closeOnClick
                  onClick={() =>
                    void navigate({
                      to: "/bot",
                      search: { env: candidate.environmentId },
                      replace: true,
                    })
                  }
                >
                  {label}
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    ) : null;

  return (
    <BotEnvironmentSession
      key={resolvedTarget.environmentId}
      environmentId={resolvedTarget.environmentId}
      configuredThreadId={resolvedTarget.settings.botThreadId}
      botName={effectiveBotName(resolvedTarget.settings.botName)}
      botIcon={resolvedTarget.settings.botIcon}
      environmentSelector={environmentSelector}
    />
  );
}

function BotEnvironmentSession({
  environmentId,
  configuredThreadId,
  botName,
  botIcon,
  environmentSelector,
}: {
  readonly environmentId: EnvironmentId;
  readonly configuredThreadId: ThreadId | null;
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly environmentSelector: React.ReactNode;
}) {
  const gt = useGT();
  const canEnsureBot = useAtomValue(serverEnvironment.ensureBot.permissionAtom(environmentId));
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const [ensuredState, setEnsuredState] = useState<{
    readonly forConfiguredId: ThreadId | null;
    readonly threadId: ThreadId;
  } | null>(null);
  const [failedAttempt, setFailedAttempt] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const ensuredAttemptKeyRef = useRef<string | null>(null);

  // A just-ensured thread must win over the configured id until the settings stream catches up,
  // but only for the configured id it was ensured against.
  const effectiveEnsuredId =
    ensuredState !== null && ensuredState.forConfiguredId === configuredThreadId
      ? ensuredState.threadId
      : null;
  const activeThreadId = effectiveEnsuredId ?? configuredThreadId;
  const activeThreadRef =
    activeThreadId !== null ? scopeThreadRef(environmentId, activeThreadId) : null;
  const activeThreadShell = useQuietThreadShell(activeThreadRef);
  const poppedOut = useThreadPopout(activeThreadRef) !== undefined;
  // A missing shell covers deleted threads, cold starts and a bounded shell window; once ensureBot
  // confirms the thread for this configured id, ChatView can hydrate from projection without a shell.
  const shellBlocked =
    activeThreadShell !== null &&
    (activeThreadShell.archivedAt !== null || activeThreadShell.settledOverride === "settled");
  const needsEnsure =
    activeThreadId === null ||
    shellBlocked ||
    (activeThreadShell === null && effectiveEnsuredId === null);
  const attemptKey = `${environmentId}:${configuredThreadId ?? "none"}:${retryCount}`;
  const errorMessage = failedAttempt?.key === attemptKey ? failedAttempt.message : null;

  useOpenThreadFamily(activeThreadRef, activeThreadRef !== null && activeThreadShell === null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures the environment's Bot thread exists on mount or retry when none is active
  useEffect(() => {
    if (!needsEnsure || !canEnsureBot) return;
    if (ensuredAttemptKeyRef.current === attemptKey) return;
    ensuredAttemptKeyRef.current = attemptKey;
    let cancelled = false;
    void ensureBot({ environmentId, input: {} }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        setEnsuredState({ forConfiguredId: configuredThreadId, threadId: result.value.threadId });
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setFailedAttempt({
          key: attemptKey,
          message: thrownErrorMessage(error, m) ?? gt`Could not open Bot.`,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [attemptKey, canEnsureBot, configuredThreadId, ensureBot, environmentId, gt, needsEnsure]);

  const readyThreadId = !needsEnsure ? activeThreadId : null;

  if (readyThreadId !== null && poppedOut && activeThreadRef !== null) {
    return (
      <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
        <WorkspacePageHeader electron={isElectron}>
          <div className="flex min-w-0 items-center gap-2">
            <BotPetIcon icon={botIcon} />
            <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{botName}</h2>
            {environmentSelector}
          </div>
        </WorkspacePageHeader>
        <PoppedOutThreadState threadRef={activeThreadRef} />
      </SidebarInset>
    );
  }

  if (readyThreadId !== null) {
    return (
      <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
        <ChatView
          key={`bot:${environmentId}:${readyThreadId}`}
          environmentId={environmentId}
          threadId={readyThreadId}
          routeKind="server"
          botPage
          botHeaderAddon={environmentSelector}
        />
      </SidebarInset>
    );
  }

  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
      <WorkspacePageHeader electron={isElectron}>
        <div className="flex min-w-0 items-center gap-2">
          <BotPetIcon icon={botIcon} />
          <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{botName}</h2>
          {environmentSelector}
        </div>
      </WorkspacePageHeader>
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          {errorMessage !== null ? (
            <>
              <EmptyTitle>{gt`Could not open ${{ name: botName }}`}</EmptyTitle>
              <EmptyDescription>{errorMessage}</EmptyDescription>
            </>
          ) : !canEnsureBot ? (
            <>
              <EmptyTitle>{gt`${{ name: botName }} is unavailable`}</EmptyTitle>
              <EmptyDescription>
                {gt`This connection does not have permission to start Bot on this environment.`}
              </EmptyDescription>
            </>
          ) : (
            <>
              <div className="mb-2 flex justify-center">
                <Spinner />
              </div>
              <EmptyTitle>{gt`Starting ${{ name: botName }}…`}</EmptyTitle>
              <EmptyDescription>
                {gt`Preparing your assistant workspace and thread.`}
              </EmptyDescription>
            </>
          )}
        </EmptyHeader>
        {errorMessage !== null ? (
          <EmptyContent>
            <Button size="sm" onClick={() => setRetryCount((count) => count + 1)}>
              {gt`Try again`}
            </Button>
          </EmptyContent>
        ) : null}
      </Empty>
    </SidebarInset>
  );
}
