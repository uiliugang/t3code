import { DEFAULT_BOT_ICON, type BotIconId } from "@t3tools/contracts";
import { msg } from "gt-react";
import {
  BirdIcon,
  BotIcon,
  CatIcon,
  DogIcon,
  FishIcon,
  PawPrintIcon,
  RabbitIcon,
  SquirrelIcon,
  TurtleIcon,
  type LucideIcon,
} from "lucide-react";

import type { BotIndicatorState } from "../../lib/bot";
import { cn } from "../../lib/utils";
import {
  indicatorToPetVisualState,
  useBotPetAppearance,
  type BotPetAppearance,
  type BotPetVisualState,
} from "./botPetState";

export const BOT_ICON_COMPONENTS: Record<BotIconId, LucideIcon> = {
  cat: CatIcon,
  paw: PawPrintIcon,
  dog: DogIcon,
  rabbit: RabbitIcon,
  bird: BirdIcon,
  squirrel: SquirrelIcon,
  turtle: TurtleIcon,
  fish: FishIcon,
  bot: BotIcon,
};

export const BOT_ICON_LABELS: Record<BotIconId, string> = {
  cat: msg("Cat"),
  paw: msg("Cat paw"),
  dog: msg("Dog"),
  rabbit: msg("Rabbit"),
  bird: msg("Bird"),
  squirrel: msg("Squirrel"),
  turtle: msg("Turtle"),
  fish: msg("Fish"),
  bot: msg("Robot"),
};

function PixelCatGlyph({
  visualState,
  className,
}: {
  readonly visualState: BotPetVisualState;
  readonly className?: string | undefined;
}) {
  const accent =
    visualState === "stuck"
      ? "var(--destructive)"
      : visualState === "attention"
        ? "var(--warning)"
        : visualState === "celebrate"
          ? "var(--success)"
          : visualState === "working"
            ? "var(--info)"
            : "var(--muted-foreground)";
  const earsY = visualState === "attention" ? 1 : 2;
  const bodyOpacity = visualState === "offline" ? 0.42 : 1;

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      shapeRendering="crispEdges"
      className={cn(
        "size-4 shrink-0",
        visualState === "celebrate" && "motion-safe:transition-transform",
        className,
      )}
    >
      <g opacity={bodyOpacity}>
        <rect x="3" y={earsY} width="2" height="3" fill="currentColor" />
        <rect x="11" y={earsY} width="2" height="3" fill="currentColor" />
        <rect x="3" y="5" width="10" height="7" fill="currentColor" />
        <rect x="4" y="12" width="8" height="2" fill="currentColor" />
        <rect x="13" y="10" width="2" height="2" fill="currentColor" />
        {visualState === "idle" || visualState === "offline" ? (
          <>
            <rect x="5" y="8" width="2" height="1" fill="var(--background)" />
            <rect x="9" y="8" width="2" height="1" fill="var(--background)" />
          </>
        ) : visualState === "stuck" ? (
          <>
            <rect x="5" y="7" width="1" height="1" fill={accent} />
            <rect x="6" y="8" width="1" height="1" fill={accent} />
            <rect x="9" y="8" width="1" height="1" fill={accent} />
            <rect x="10" y="7" width="1" height="1" fill={accent} />
          </>
        ) : visualState === "celebrate" ? (
          <>
            <rect x="5" y="7" width="2" height="1" fill={accent} />
            <rect x="9" y="7" width="2" height="1" fill={accent} />
            <rect x="7" y="9" width="2" height="1" fill={accent} />
          </>
        ) : (
          <>
            <rect x="5" y="7" width="1" height="2" fill="var(--background)" />
            <rect x="10" y="7" width="1" height="2" fill="var(--background)" />
          </>
        )}
        <rect x="7" y="9" width="2" height="1" fill="var(--background)" opacity="0.6" />
      </g>
      {visualState === "working" ? <rect x="5" y="13" width="6" height="1" fill={accent} /> : null}
      {visualState === "attention" ? (
        <>
          <rect x="14" y="1" width="2" height="3" fill={accent} />
          <rect x="14" y="5" width="2" height="1" fill={accent} />
        </>
      ) : null}
      {visualState === "stuck" ? <rect x="14" y="2" width="2" height="2" fill={accent} /> : null}
      {visualState === "celebrate" ? (
        <>
          <rect x="1" y="2" width="1" height="1" fill={accent} />
          <rect x="14" y="2" width="1" height="1" fill={accent} />
        </>
      ) : null}
    </svg>
  );
}

export function BotPetIcon({
  icon,
  status = "idle",
  visualState,
  appearance,
  usePreferredAppearance = false,
  className,
  iconClassName,
}: {
  readonly icon?: BotIconId | null | undefined;
  readonly status?: BotIndicatorState;
  readonly visualState?: BotPetVisualState | undefined;
  readonly appearance?: BotPetAppearance | undefined;
  /** When true, honors the user's Pixel Cat / linear icon toggle; settings pickers leave false. */
  readonly usePreferredAppearance?: boolean | undefined;
  readonly className?: string;
  readonly iconClassName?: string;
}) {
  const preferredAppearance = useBotPetAppearance();
  const resolvedState = visualState ?? indicatorToPetVisualState(status);
  const resolvedAppearance: BotPetAppearance =
    appearance ?? (usePreferredAppearance ? preferredAppearance : "icon");

  if (resolvedAppearance === "pixel_cat") {
    return (
      <span
        data-bot-pet-state={resolvedState}
        className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
      >
        <PixelCatGlyph visualState={resolvedState} className={iconClassName} />
      </span>
    );
  }

  const Icon = BOT_ICON_COMPONENTS[icon ?? DEFAULT_BOT_ICON];
  const showDot =
    resolvedState === "stuck" ||
    resolvedState === "attention" ||
    resolvedState === "working" ||
    resolvedState === "celebrate";
  const dotClass =
    resolvedState === "stuck"
      ? "bg-destructive"
      : resolvedState === "attention"
        ? "bg-warning"
        : resolvedState === "celebrate"
          ? "bg-success"
          : "bg-info";

  return (
    <span
      data-bot-pet-state={resolvedState}
      className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
    >
      <Icon
        aria-hidden="true"
        className={cn(
          "size-4 shrink-0",
          resolvedState === "offline" && "opacity-45",
          iconClassName,
        )}
      />
      {showDot ? (
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -top-0.5 -right-0.5 size-1.5 rounded-full ring-2 ring-background",
            dotClass,
          )}
        />
      ) : null}
    </span>
  );
}
