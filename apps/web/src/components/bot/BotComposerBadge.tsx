import type { EnvironmentId } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import type { MouseEvent } from "react";

import { DEFAULT_BOT_NAME_MSG } from "../../lib/bot";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import {
  BotPetCountBadge,
  BotPetMicroBubble,
  resolveBotAnchorAriaLabel,
  resolveBotAnchorMicroBubble,
  useBotPetHop,
} from "./BotAmbientAnchors";
import { toggleBotAmbientSheet, useBotAmbientState } from "./botAmbientStore";
import { BotPetIcon } from "./BotPetIcon";
import { useActiveBotEntryPlacement, useAllEnvironmentsBotData } from "./useAllEnvironmentsBotData";
import { useComposerPetDock } from "./useComposerPetDock";

interface ComposerBadgeProps {
  readonly hasLeadingShoulder: boolean;
  readonly scrollToEndShown?: boolean | undefined;
  readonly dictationShown?: boolean | undefined;
  /** The active thread's environment; prefers that environment when picking the primary Bot. */
  readonly environmentId?: EnvironmentId | null | undefined;
  /** Hides the perched pet when top banners, pending questions, or completion menus claim the dock. */
  readonly hidden?: boolean | undefined;
}

export function BotComposerBadge(props: ComposerBadgeProps) {
  const ownerWindow = useOwnerWindow();
  const pathname = useLocation({ select: (location) => location.pathname });

  if (props.hidden || ownerWindow !== window || pathname === "/bot") {
    return null;
  }

  return <BotComposerBadgePlacementGate {...props} />;
}

function BotComposerBadgePlacementGate(props: ComposerBadgeProps) {
  const placement = useActiveBotEntryPlacement(props.environmentId);
  if (placement !== "composer_pet") {
    return null;
  }
  return <BotComposerBadgeActive {...props} />;
}

function BotComposerBadgeActive(props: ComposerBadgeProps) {
  const gt = useGT();
  const m = useMessages();
  const ambientState = useBotAmbientState();
  const data = useAllEnvironmentsBotData({ preferredEnvironmentId: props.environmentId });
  const { hopping, hopNonce, triggerHop } = useBotPetHop();

  const visible = data.activeTarget !== null && data.placement === "composer_pet";
  const pendingCount = data.aggregated.totalPendingCount;
  const ariaLabel = resolveBotAnchorAriaLabel(data, gt, m(DEFAULT_BOT_NAME_MSG));
  const microBubble = ambientState.open ? null : resolveBotAnchorMicroBubble(data, gt);
  const dockRef = useComposerPetDock({
    environmentId: visible ? (props.environmentId ?? data.activeTarget?.environmentId) : undefined,
    hasBubble: microBubble !== null,
    hasStash: props.hasLeadingShoulder,
    hasScrollButton: props.scrollToEndShown === true,
    hasDictation: props.dictationShown === true,
  });

  if (!visible) return null;

  const handleActivate = (event: MouseEvent<HTMLButtonElement>) => {
    triggerHop(event);
    toggleBotAmbientSheet();
  };

  return (
    <div
      ref={dockRef}
      data-bot-anchor="composer_pet"
      data-bot-composer-pet="true"
      className="pointer-events-none absolute top-0 left-0 z-20 flex w-max group-has-data-[composer-banner-surface=detached]/composer-surface:hidden"
    >
      {microBubble !== null ? (
        <div
          data-pet-bubble
          className="absolute right-full bottom-1.5 flex w-max pr-2 data-[flipped]:right-auto data-[flipped]:left-full data-[flipped]:pr-0 data-[flipped]:pl-2"
        >
          <BotPetMicroBubble
            bubble={microBubble}
            ariaLabel={ariaLabel}
            onPointerDown={(event) => event.preventDefault()}
            onClick={handleActivate}
          />
        </div>
      ) : null}
      <button
        type="button"
        data-testid="bot-composer-badge"
        aria-label={ariaLabel}
        aria-expanded={ambientState.open}
        aria-pressed={ambientState.open}
        onDragStart={(event) => event.preventDefault()}
        onClick={handleActivate}
        className={cn(
          "pointer-events-auto relative inline-flex cursor-grab touch-none items-end justify-center rounded-xl text-foreground/90 outline-none select-none [-webkit-touch-callout:none] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out pointer-coarse:min-h-11 pointer-coarse:min-w-11",
          hopping && "motion-safe:-translate-y-1.5",
          ambientState.open && "text-foreground",
        )}
      >
        <BotPetIcon
          petStyle={data.effectivePetStyle}
          visualState={data.visualState}
          hideCornerCue={pendingCount > 0}
          animated
          interactive
          jumpNonce={hopNonce}
          iconClassName="size-9"
          spriteIconClassName="size-[52px]"
        />
        <BotPetCountBadge count={pendingCount} hasDanger={data.aggregated.hasDanger} />
      </button>
    </div>
  );
}
