import { createFileRoute, Navigate } from "@tanstack/react-router";

import { BotSettingsPanel } from "../components/settings/BotAgentSettingsSection";
import { useHasBotEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import { useEnvironments } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/bot")({
  component: BotSettingsRoute,
});

function BotSettingsRoute() {
  const enabled = useHasBotEnvironment();
  // Only redirect once every environment reported flags; one may enable Bot after another loads.
  const { isReady, environments } = useEnvironments();
  const allReported =
    isReady && environments.every((environment) => environment.serverConfig !== null);
  if (!enabled && allReported) return <Navigate to="/settings/labs" replace />;
  return <BotSettingsPanel />;
}
