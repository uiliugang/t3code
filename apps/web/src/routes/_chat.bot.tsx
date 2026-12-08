import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { BotPage } from "../components/bot/BotPage";

export const Route = createFileRoute("/_chat/bot")({
  validateSearch: (raw: Record<string, unknown>): { env?: EnvironmentId | undefined } => {
    const env = typeof raw.env === "string" ? raw.env.trim() : "";
    return env.length > 0 ? { env: EnvironmentId.make(env) } : {};
  },
  component: BotPage,
});
