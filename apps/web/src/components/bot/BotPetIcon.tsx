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

export function BotPetIcon({
  icon,
  status = "idle",
  className,
  iconClassName,
}: {
  readonly icon?: BotIconId | null | undefined;
  readonly status?: BotIndicatorState;
  readonly className?: string;
  readonly iconClassName?: string;
}) {
  const Icon = BOT_ICON_COMPONENTS[icon ?? DEFAULT_BOT_ICON];
  return (
    <span className={cn("relative inline-flex shrink-0 items-center justify-center", className)}>
      <Icon aria-hidden="true" className={cn("size-4 shrink-0", iconClassName)} />
      {status !== "idle" ? (
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -top-0.5 -right-0.5 size-1.5 rounded-full ring-2 ring-background",
            status === "attention" ? "bg-warning" : "bg-primary",
          )}
        />
      ) : null}
    </span>
  );
}
