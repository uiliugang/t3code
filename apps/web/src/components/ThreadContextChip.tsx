import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  effectiveBotName,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { MessagesSquareIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { use } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { SideThreadsOpenContext, useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { canOpenLinkedReadInPanel, isSubagentSidePanelTarget } from "~/lib/relatedThreadPanel";
import { openLinkedThreadRead, openSideThread, resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { readLocalApi } from "~/localApi";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { readThreadShell, useProject } from "~/state/entities";
import {
  isUnconnectedCrossEnvTarget,
  readLinkedEnvironmentLabel,
  readLinkedThreadOpen,
  readPeerLinkLabel,
} from "~/state/linkedThreadView";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { localizedBotName } from "../lib/bot";
import { BotPetIcon } from "./bot/BotPetIcon";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadChipHoverCard } from "./ThreadChipHoverCard";
import { ThreadHoverCardPopup } from "./ThreadHoverCard";
import { Tooltip, TooltipTrigger } from "./ui/tooltip";

interface BotChipIdentity {
  readonly botEnabled: boolean;
  readonly botThreadId: ThreadId | null;
  readonly botName: string;
}

/** Per-environment Bot identity for thread chips; avoids re-rendering on unrelated settings. */
export const botChipIdentityAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): BotChipIdentity | null => {
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    if (settings === null) return null;
    const next: BotChipIdentity = {
      botEnabled: settings.botEnabled,
      botThreadId: settings.botThreadId,
      botName: effectiveBotName(settings.botName),
    };
    const previous = Option.getOrNull(get.self<BotChipIdentity | null>());
    return previous !== null &&
      previous.botEnabled === next.botEnabled &&
      previous.botThreadId === next.botThreadId &&
      previous.botName === next.botName
      ? previous
      : next;
  }).pipe(Atom.withLabel(`web-bot-chip-identity:${environmentId}`)),
);

export function isBotChipThread(threadId: ThreadId, identity: BotChipIdentity | null): boolean {
  return identity?.botThreadId === threadId || threadId.startsWith("bot:");
}

const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();
const selectShellProjectId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.projectId;

let latestLinkedChipOpenGeneration = 0;

function nextLinkedChipOpenGeneration(): number {
  latestLinkedChipOpenGeneration += 1;
  return latestLinkedChipOpenGeneration;
}

function isCurrentLinkedChipOpenGeneration(generation: number): boolean {
  return generation === latestLinkedChipOpenGeneration;
}

export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title">;
  /** The thread showing this chip; subagent links open in its side panel when available. */
  panelRef?: ScopedThreadRef | null | undefined;
  projectId?: ProjectId | null;
  copyMarkdown?: string;
  unreadable?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = props.record;
  const threadRef = { environmentId, threadId };
  const botIdentity = useAtomValue(botChipIdentityAtom(environmentId));
  const isBot = isBotChipThread(threadId, botIdentity);
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const shellTitle = useAtomValue(shellAtom, selectShellTitle);
  const shellProjectId = useAtomValue(shellAtom, selectShellProjectId);
  const lookup = useEnvironmentQuery(
    !isBot && shellTitle === null && props.projectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const projectId = shellProjectId ?? props.projectId ?? metadata?.projectId;
  const project = useProject(
    !isBot && projectId ? scopeProjectRef(environmentId, projectId) : null,
  );
  const title = isBot
    ? localizedBotName(botIdentity?.botName ?? props.record.title, m)
    : shellTitle || metadata?.title.trim() || props.record.title;
  const navigate = useNavigate();
  const router = useRouter();
  const view = useOwnerWindow();
  const canOpenSideThreads = use(SideThreadsOpenContext);
  const trigger = useSideThreadTrigger();
  const openSubagentChip = (intent: SideThreadOpenIntent) => {
    nextLinkedChipOpenGeneration();
    if (!props.panelRef) return;
    openSideThread({
      threadRef,
      panelRef: props.panelRef,
      intent,
      navigate: (ref) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
        }),
    });
  };
  const openLiveOrLinked = (
    panelRef: ScopedThreadRef,
    intent: SideThreadOpenIntent,
    linkedLabel: string | null,
  ) => {
    // Re-check live connection state first so a freshly connected machine opens interactively.
    if (!isUnconnectedCrossEnvTarget(threadRef, panelRef)) {
      if (isSubagentSidePanelTarget(threadRef, panelRef, readThreadShell(threadRef))) {
        openSideThread({
          threadRef,
          panelRef,
          intent,
          navigate: (ref) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(ref),
            }),
        });
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
      return;
    }
    if (linkedLabel !== null) {
      openLinkedThreadRead({
        panelRef: canOpenLinkedReadInPanel(threadRef, panelRef) ? panelRef : null,
        target: {
          viaEnvironmentId: panelRef.environmentId,
          ...threadRef,
          label: linkedLabel,
          title,
        },
        intent,
        navigate,
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
  const openLinkedChip = (intent: SideThreadOpenIntent) => {
    const panelRef = props.panelRef;
    if (!panelRef) return;
    const generation = nextLinkedChipOpenGeneration();
    if (!isUnconnectedCrossEnvTarget(threadRef, panelRef)) {
      openLiveOrLinked(panelRef, intent, null);
      return;
    }
    const cachedLabel = readPeerLinkLabel(panelRef.environmentId, environmentId);
    if (cachedLabel !== null) {
      openLiveOrLinked(panelRef, intent, cachedLabel);
      return;
    }
    const startedLocation = router.latestLocation;
    void readLinkedThreadOpen(panelRef.environmentId, environmentId).then((open) => {
      if (
        !isCurrentLinkedChipOpenGeneration(generation) ||
        router.latestLocation !== startedLocation
      ) {
        return;
      }
      openLiveOrLinked(
        panelRef,
        intent,
        open === "linked"
          ? (readLinkedEnvironmentLabel(panelRef.environmentId, environmentId) ?? environmentId)
          : null,
      );
    });
  };
  const subagentTrigger = trigger(openSubagentChip);
  const linkedTrigger = trigger(openLinkedChip, {
    panel: () => canOpenLinkedReadInPanel(threadRef, props.panelRef),
  });
  const linkRender =
    isBot && botIdentity?.botEnabled === true ? (
      <Link to="/bot" search={{ env: environmentId }} draggable={false} />
    ) : (
      <Link
        to="/$environmentId/$threadId"
        params={{ environmentId, threadId }}
        onClick={(event) => {
          const shell = readThreadShell(threadRef);
          if (shell?.lineage.sideChat === true) {
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            ) {
              return;
            }
            nextLinkedChipOpenGeneration();
            // A side chat opens as a tab beside its parent, not as its own page.
            event.preventDefault();
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                resolveThreadOpenRoute(threadRef, shell, view !== window),
              ),
            });
            return;
          }
          if (!canOpenSideThreads || event.button !== 0 || event.shiftKey || event.altKey) {
            return;
          }
          if (isUnconnectedCrossEnvTarget(threadRef, props.panelRef)) {
            event.preventDefault();
            linkedTrigger.onClick?.(event);
            return;
          }
          nextLinkedChipOpenGeneration();
          if (!isSubagentSidePanelTarget(threadRef, props.panelRef, shell)) {
            return;
          }
          event.preventDefault();
          subagentTrigger.onClick?.(event);
        }}
        onMouseDown={(event) => {
          if (!canOpenSideThreads || event.button !== 1) return;
          if (isUnconnectedCrossEnvTarget(threadRef, props.panelRef)) {
            linkedTrigger.onMouseDown?.(event);
            return;
          }
          if (!isSubagentSidePanelTarget(threadRef, props.panelRef, readThreadShell(threadRef))) {
            return;
          }
          subagentTrigger.onMouseDown?.(event);
        }}
        onAuxClick={(event) => {
          if (!canOpenSideThreads || event.button !== 1) return;
          if (isUnconnectedCrossEnvTarget(threadRef, props.panelRef)) {
            linkedTrigger.onAuxClick?.(event);
            return;
          }
          if (!isSubagentSidePanelTarget(threadRef, props.panelRef, readThreadShell(threadRef))) {
            return;
          }
          subagentTrigger.onAuxClick?.(event);
        }}
        onKeyDown={(event) => {
          if (!canOpenSideThreads || event.key !== "Enter") return;
          if (isUnconnectedCrossEnvTarget(threadRef, props.panelRef)) {
            linkedTrigger.onKeyDown?.(event);
            return;
          }
          if (!isSubagentSidePanelTarget(threadRef, props.panelRef, readThreadShell(threadRef))) {
            return;
          }
          subagentTrigger.onKeyDown?.(event);
        }}
        onContextMenu={(event) => {
          if (!canOpenSideThreads) return;
          if (isUnconnectedCrossEnvTarget(threadRef, props.panelRef)) {
            const panelRef = props.panelRef;
            const api = readLocalApi();
            if (!api) return;
            event.preventDefault();
            event.stopPropagation();
            const position = { x: event.clientX, y: event.clientY };
            const source = contextMenuSourceOf(event);
            const generation = nextLinkedChipOpenGeneration();
            const startedLocation = router.latestLocation;
            const showCrossEnvMenu = (linkedLabel: string | null) => {
              if (
                !isCurrentLinkedChipOpenGeneration(generation) ||
                router.latestLocation !== startedLocation
              ) {
                return;
              }
              const connectedNow = !isUnconnectedCrossEnvTarget(threadRef, panelRef);
              const panelOption =
                view === window &&
                (connectedNow
                  ? isSubagentSidePanelTarget(threadRef, panelRef, readThreadShell(threadRef))
                  : linkedLabel !== null && canOpenLinkedReadInPanel(threadRef, panelRef));
              const items = [
                ...(panelOption ? ([{ id: "panel", label: gt`Open in side panel` }] as const) : []),
                { id: "main", label: gt`Open in main view` },
              ] as const;
              void api.contextMenu.show(items, position, source).then(
                (clicked) => {
                  if (
                    !isCurrentLinkedChipOpenGeneration(generation) ||
                    router.latestLocation !== startedLocation
                  ) {
                    return;
                  }
                  if (clicked !== "panel" && clicked !== "main") return;
                  openLiveOrLinked(panelRef, clicked, linkedLabel);
                },
                () => undefined,
              );
            };
            const cachedLabel = readPeerLinkLabel(panelRef.environmentId, environmentId);
            if (cachedLabel !== null) {
              showCrossEnvMenu(cachedLabel);
              return;
            }
            void readLinkedThreadOpen(panelRef.environmentId, environmentId).then((open) =>
              showCrossEnvMenu(
                open === "linked"
                  ? (readLinkedEnvironmentLabel(panelRef.environmentId, environmentId) ??
                      environmentId)
                  : null,
              ),
            );
            return;
          }
          if (!isSubagentSidePanelTarget(threadRef, props.panelRef, readThreadShell(threadRef))) {
            return;
          }
          nextLinkedChipOpenGeneration();
          subagentTrigger.onContextMenu?.(event);
        }}
        draggable={false}
      />
    );
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind={isBot ? "bot" : "thread"}
            {...(props.unreadable ? { state: "invalid" as const } : {})}
            render={linkRender}
            aria-label={isBot ? gt`Bot, ${{ title }}` : gt`Thread, ${{ title }}`}
            data-bot-mention-chip={isBot ? "true" : undefined}
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            {isBot ? (
              <BotPetIcon environmentId={environmentId} hideCornerCue iconClassName="size-[1em]" />
            ) : project ? (
              <ProjectFavicon project={project} className="size-[1em] self-center" />
            ) : (
              <MessagesSquareIcon />
            )}
            <ContextChipLabel data-privacy={isBot ? undefined : "title"} dir={textDirection(title)}>
              {title}
            </ContextChipLabel>
          </ContextChip>
        }
      />
      <ThreadHoverCardPopup side="top">
        <ThreadChipHoverCard
          threadRef={threadRef}
          title={title}
          project={isBot ? null : project}
          isBot={isBot}
          unreadable={props.unreadable === true}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}
