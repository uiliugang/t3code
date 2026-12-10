import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { BotPage } from "../components/bot/BotPage";

type BotView = "router" | "lanes" | "watchdog";

function parseView(raw: unknown): BotView | undefined {
  return raw === "lanes" || raw === "watchdog" || raw === "router" ? raw : undefined;
}

export const Route = createFileRoute("/_chat/bot")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): {
    env?: EnvironmentId | undefined;
    view?: BotView | undefined;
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
