import type { BotIconId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { BotPetIcon } from "./BotPetIcon";
import type { BotPetVisualState } from "./botPetState";

const STARTER_PROMPTS = [
  msg`Summarize my active threads and blockers`,
  msg`Check open pull requests and failing checks`,
] as const;

export interface BotEmptyWelcomeProps {
  readonly botName: string;
  readonly botIcon: BotIconId;
  readonly globalSupervision: boolean;
  readonly visualState?: BotPetVisualState | undefined;
  readonly activeTaskCount?: number | undefined;
  readonly onSelectPrompt: (prompt: string) => void;
}

export function BotEmptyWelcome({
  botName,
  botIcon,
  globalSupervision,
  visualState = "idle",
  activeTaskCount = 0,
  onSelectPrompt,
}: BotEmptyWelcomeProps) {
  const gt = useGT();
  const m = useMessages();
  const [petted, setPetted] = useState(false);

  const statusLine = petted
    ? gt`Standing by. I will flag you as soon as anything needs your call.`
    : visualState === "offline"
      ? gt`Offline. Reconnect to resume background follow-up.`
      : visualState === "stuck"
        ? gt`Automatic recovery paused on a supervised thread.`
        : visualState === "attention"
          ? gt`Waiting on your decision above before continuing.`
          : activeTaskCount > 0
            ? gt`Quietly watching ${plural(
                { count: activeTaskCount },
                {
                  one: part`${{ count: activeTaskCount }} active task`,
                  other: part`${{ count: activeTaskCount }} active tasks`,
                },
              )} in the background.`
            : gt`All calm. Nothing needs your call right now.`;

  return (
    <div data-bot-empty-welcome className="flex max-w-sm flex-col items-center gap-3.5 text-center">
      <div className="rounded-xl bg-muted/75 px-3 py-1.5 text-xs leading-relaxed text-foreground">
        {statusLine}
      </div>
      <button
        type="button"
        aria-label={gt`Interact with ${{ name: botName }}`}
        onClick={() => setPetted((value) => !value)}
        className={cn(
          "inline-flex cursor-pointer items-center justify-center rounded-2xl p-2 text-foreground outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          petted && "-translate-y-0.5 motion-safe:transition-transform",
        )}
      >
        <BotPetIcon
          icon={botIcon}
          visualState={petted ? "celebrate" : visualState}
          usePreferredAppearance
          iconClassName="size-12"
        />
      </button>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {STARTER_PROMPTS.map((prompt) => {
          const text = m(prompt);
          return (
            <Button key={text} size="xs" variant="outline" onClick={() => onSelectPrompt(text)}>
              {text}
            </Button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
        <span>{botName}</span>
        <span aria-hidden>·</span>
        <span>{globalSupervision ? gt`Global supervision` : gt`Mention supervision`}</span>
        <span aria-hidden>·</span>
        <Link
          to="/settings/bot"
          className="font-medium underline-offset-4 hover:text-foreground hover:underline"
        >
          {gt`${{ name: botName }} settings`}
        </Link>
      </div>
    </div>
  );
}
