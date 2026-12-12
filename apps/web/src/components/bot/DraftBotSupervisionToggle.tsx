import { useAtomValue } from "@effect/atom-react";
import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import type { DraftId } from "../../composerDraftStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { ComposerContextLabel } from "../ComposerContextLabel";
import { ComposerControl } from "../chat/ComposerControl";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotPetIcon } from "./BotPetIcon";

/**
 * Per-draft Bot supervision switch in the composer's bottom context strip. Absent state inherits
 * the environment's `botGlobalSupervision`; a click stores an explicit override, and switching
 * back to the environment default clears it again.
 */
export function DraftBotSupervisionToggle({
  draftId,
  environmentId,
  disabled = false,
}: {
  readonly draftId: DraftId;
  readonly environmentId: EnvironmentId;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const settings = useServerConfigs().get(environmentId)?.settings;
  const canUpdateBotSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const draftBotSupervision = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId)?.botSupervision : undefined,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);

  if (settings?.botEnabled !== true) return null;

  const supervised = draftBotSupervision ?? settings.botGlobalSupervision;
  const botName = effectiveBotName(settings.botName);
  const label = gt`${{ name: botName }} supervision`;
  const tooltipLabel = supervised
    ? gt`${{ name: botName }} will supervise this thread`
    : gt`${{ name: botName }} will not supervise this thread`;

  return (
    <SharedTooltipTrigger
      label={tooltipLabel}
      render={
        <ComposerControl
          size="xs"
          role="switch"
          aria-checked={supervised}
          aria-label={label}
          data-testid="draft-bot-supervision-toggle"
          data-composer-context-control
          disabled={!canUpdateBotSettings || disabled}
          className={cn(
            "min-w-0 shrink-0 transition-colors duration-150",
            supervised && "text-foreground dark:text-foreground",
          )}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            const next = !supervised;
            setDraftThreadContext(draftId, {
              botSupervision: next === settings.botGlobalSupervision ? null : next,
            });
          }}
        />
      }
    >
      <BotPetIcon icon={settings.botIcon} iconClassName="size-3" />
      <ComposerContextLabel>{label}</ComposerContextLabel>
      <span
        aria-hidden
        className={cn(
          "inline-flex h-3 w-5 shrink-0 items-center rounded-full p-0.5 transition-colors duration-150",
          supervised ? "bg-primary" : "bg-foreground/20",
        )}
      >
        <span
          className={cn(
            "size-2 rounded-full bg-background shadow-2xs transition-transform duration-150",
            supervised ? "translate-x-2 rtl:-translate-x-2" : "translate-x-0",
          )}
        />
      </span>
    </SharedTooltipTrigger>
  );
}
