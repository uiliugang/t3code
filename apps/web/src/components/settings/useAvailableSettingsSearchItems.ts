import { hasMeituanIntegrationForScope } from "@t3tools/client-runtime/meituanSettings";
import { phoneAlertHoldTargets } from "@t3tools/client-runtime/phone-alert-hold";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";

import { usePrimaryCloudLinkState } from "~/cloud/cloudLinkState";
import { hasRelayConfig } from "~/cloud/publicConfig";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { usePeerLinkHosts } from "~/state/peerLinks";
import { useEnvironmentScope } from "~/state/session";
import { isProviderSettingsEnvironmentAvailable } from "./ProviderSettingsPanel.logic";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import {
  filterAvailableSettingsSearchItems,
  getThreadAutoSettlementSearchAvailability,
} from "./settingsSearch";

/** Any environment whose server enables secret providers; gates the Secrets page, nav and search. */
export function useHasSecretProvidersEnvironment() {
  const { environments } = useEnvironments();
  return environments.some((environment) =>
    hasFeatureFlag(environment.serverConfig, "secretProviders"),
  );
}

/** Any environment whose server enables the assistant; gates the Bot page, nav and search. */
export function useHasBotEnvironment() {
  const { environments } = useEnvironments();
  return environments.some((environment) => environment.serverConfig?.settings.botEnabled === true);
}

/** Connected environment in the active settings scope enables Meituan integration; gates the Meituan tab and search items. */
export function useHasMeituanIntegrationEnvironment() {
  const { environments } = useEnvironments();
  const settingsScope = useOptionalSettingsScope();
  return hasMeituanIntegrationForScope(
    environments,
    settingsScope?.scope.environmentIds,
    settingsScope?.targets,
  );
}

/** Any environment whose server enables the apksim experimental simulator. */
function useHasApksimEnvironment() {
  const { environments } = useEnvironments();
  return environments.some(
    (environment) => environment.serverConfig?.settings.apksimEnabled === true,
  );
}

export function useAvailableSettingsSearchItems() {
  const { environments } = useEnvironments();
  // Explicit booleans keep flags out of the filter cache so environment updates do not rebuild the list.
  const hasEnvironment =
    environments.some((environment) => environment.serverConfig !== null) === true;
  const hasProviderSettingsEnvironment =
    environments.some((environment) =>
      isProviderSettingsEnvironmentAvailable({
        connectionPhase: environment.connection.phase,
        hasServerConfig: environment.serverConfig !== null,
      }),
    ) === true;
  // Any machine that offers it; the row then shows for a settings scope where all selected ones do.
  const hasFastWorktreeCheckoutEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout === true,
    ) === true;
  const hasDeleteOldToolCallsEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.deleteOldToolCalls === true,
    ) === true;
  const hasTaskBudgetsEnvironment = environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.taskBudgets === true,
  );
  const hasBotWorktreeReuseEnvironment = environments.some(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.botWorktreeReuse === true,
  );
  const hasSpotlightExclusionEnvironment =
    environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.spotlightExclusion === true,
    ) === true;
  const hasTextGeneratorsEnvironment =
    environments.some(
      (environment) =>
        environment.serverConfig !== null &&
        environment.serverConfig.managedPolicy?.limits?.providers?.allowedDrivers === undefined,
    ) === true;
  const hasSecretProvidersEnvironment = useHasSecretProvidersEnvironment();
  const hasBotEnvironment = useHasBotEnvironment();
  const hasMeituanIntegrationEnvironment = useHasMeituanIntegrationEnvironment();
  const hasApksimEnvironment = useHasApksimEnvironment();
  const hasThreadAutoSettlement =
    getThreadAutoSettlementSearchAvailability(environments).eligibleEnvironmentIds.length > 0;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canMaintain = useEnvironmentScope(primaryEnvironmentId, AuthEnvironmentMaintainScope);
  const hasPeerLinkHost = usePeerLinkHosts().length > 0;
  const cloudLinkState = usePrimaryCloudLinkState().data;
  const hasPhoneAlertHoldEnvironment =
    phoneAlertHoldTargets(
      environments,
      () => true,
      cloudLinkState?.publishAgentActivity === true ? primaryEnvironmentId : null,
    ).length > 0;
  // Same fallback as the Connections row: older servers imply a tunnel from `linked`.
  const managedTunnelActive =
    cloudLinkState?.linkRevoked !== true &&
    (cloudLinkState?.managedTunnelActive ?? cloudLinkState?.linked ?? false) === true;
  const localEnvironmentDisabled = isLocalEnvironmentDisabled() === true;
  const canManageLocalBackend = !localEnvironmentDisabled && canMaintain;
  const cloudPublicConfig = hasRelayConfig() === true;

  return filterAvailableSettingsSearchItems({
    localEnvironmentDisabled,
    hasCloudPublicConfig: cloudPublicConfig,
    hasEnvironment,
    hasProviderSettingsEnvironment,
    canManageLocalBackend,
    hasThreadAutoSettlement,
    managedTunnelActive,
    hasPeerLinkHost,
    hasFastWorktreeCheckoutEnvironment,
    hasDeleteOldToolCallsEnvironment,
    hasPhoneAlertHoldEnvironment,
    hasTaskBudgetsEnvironment,
    hasBotWorktreeReuseEnvironment,
    hasSpotlightExclusionEnvironment,
    hasTextGeneratorsEnvironment,
    hasPrimaryEnvironment: primaryEnvironmentId !== null,
    hasSecretProvidersEnvironment,
    hasBotEnvironment,
    hasMeituanIntegrationEnvironment,
    hasApksimEnvironment,
  });
}
