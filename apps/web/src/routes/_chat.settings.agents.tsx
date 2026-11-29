import { createFileRoute } from "@tanstack/react-router";

import { DelegationProfilesSettings } from "../components/settings/DelegationProfilesSettings";

export const Route = createFileRoute("/_chat/settings/agents")({
  component: DelegationProfilesSettings,
});
