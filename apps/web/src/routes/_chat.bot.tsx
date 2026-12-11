import { BOT_SUPERVISION_VIEWS, type BotSupervisionView } from "@t3tools/client-runtime/bot-inbox";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { BotPage } from "../components/bot/BotPage";

function parseView(raw: unknown): BotSupervisionView | undefined {
  return BOT_SUPERVISION_VIEWS.find((view) => view === raw);
}

export const Route = createFileRoute("/_chat/bot")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): {
    env?: EnvironmentId | undefined;
    view?: BotSupervisionView | undefined;
    lane?: ThreadId | undefined;
  } => {
    const env = typeof raw.env === "string" ? raw.env.trim() : "";
    const lane = typeof raw.lane === "string" ? raw.lane.trim() : "";
    const view = parseView(raw.view);
    return {
      ...(env.length > 0 ? { env: EnvironmentId.make(env) } : {}),
      ...(view !== undefined ? { view } : {}),
      ...(lane.length > 0 ? { lane: ThreadId.make(lane) } : {}),
    };
  },
  component: BotPage,
});
