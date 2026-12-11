import { useAtomValue } from "@effect/atom-react";
import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import type { DraftId } from "../../composerDraftStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { ComposerBanner } from "../chat/ComposerBanner";
import { BotPetIcon } from "./BotPetIcon";

/**
 * Per-draft Bot supervision switch on the composer's top-right shoulder. Absent state inherits
 * the environment's `botGlobalSupervision`; a click stores an explicit override, and switching
 * back to the environment default clears it again.
 */
export function DraftBotSupervisionToggle({
  draftId,
  environmentId,
  hasLeadingShoulder,
  disabled = false,
}: {
  readonly draftId: DraftId;
  readonly environmentId: EnvironmentId;
  readonly hasLeadingShoulder: boolean;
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

  return (
    <ComposerBanner.Root
      density="comfortable"
      width="content"
      data-composer-shoulder-tab
      className={cn(!hasLeadingShoulder && "ml-auto")}
    >
      <ComposerBanner.Row
        render={<button type="button" disabled={!canUpdateBotSettings || disabled} />}
        role="switch"
        aria-checked={supervised}
        aria-label={label}
        data-testid="draft-bot-supervision-toggle"
        className={cn(
          "transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-50",
          supervised ? "text-foreground" : "text-muted-foreground hover:text-foreground",
        )}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          const next = !supervised;
          setDraftThreadContext(draftId, {
            botSupervision: next === settings.botGlobalSupervision ? null : next,
          });
        }}
      >
        <ComposerBanner.Icon>
          <BotPetIcon icon={settings.botIcon} />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>{label}</ComposerBanner.Content>
        <ComposerBanner.Actions>
          <span
            aria-hidden
            className={cn(
              "me-1.5 inline-flex h-3.5 w-6 shrink-0 items-center rounded-full p-0.5 transition-colors duration-150",
              supervised ? "bg-primary" : "bg-foreground/20",
            )}
          >
            <span
              className={cn(
                "size-2.5 rounded-full bg-background shadow-xs transition-transform duration-150",
                supervised ? "translate-x-2.5 rtl:-translate-x-2.5" : "translate-x-0",
              )}
            />
          </span>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}
