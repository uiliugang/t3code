import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { buildBotIssuePrompt, queueBotHandoff } from "../../lib/botHandoff";
import { useComposerDraftStore } from "../../composerDraftStore";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

/**
 * Hands an external issue to the Bot without spending model tokens on the click: the instruction
 * only fills the composer, and the reader still sends it from the Bot thread.
 */
export function BotIssueHandoffActions({
  environmentId,
  provider,
  issueId,
  url,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: string;
  readonly issueId: string;
  readonly url: string;
  readonly title?: string | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const settings = useEnvironmentSettings(environmentId, (current) => current);
  if (settings.botEnabled !== true) return null;

  const handOff = (intent: "research" | "implement") => {
    const prompt = buildBotIssuePrompt({ title, provider, issueId, url, intent });
    if (settings.botThreadId !== null) {
      useComposerDraftStore
        .getState()
        .setPrompt(scopeThreadRef(environmentId, settings.botThreadId), prompt);
    } else {
      queueBotHandoff(environmentId, prompt);
    }
    toastManager.add({
      type: "info",
      title: gt`Prompt ready for Bot`,
      description: gt`Review it in the Bot thread before sending.`,
    });
    void navigate({ to: "/bot", search: { env: environmentId, view: "router" } });
  };

  return (
    <Menu>
      <MenuTrigger render={<Button size="xs" variant="ghost" aria-label={gt`Hand to Bot`} />}>
        <BotIcon aria-hidden strokeWidth={1.5} />
        {gt`Hand to Bot`}
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => handOff("research")}>{gt`Ask Bot to research`}</MenuItem>
        <MenuItem onClick={() => handOff("implement")}>{gt`Ask Bot to implement`}</MenuItem>
      </MenuPopup>
    </Menu>
  );
}
