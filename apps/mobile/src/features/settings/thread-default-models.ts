import {
  workspaceConfigRequiresMultipleRoots,
  type ServerConfig,
  type SettingsModelSelection,
} from "@t3tools/contracts";
import { resolveVirtualModel, virtualModelFitsRole } from "@t3tools/shared/virtualModels";

import {
  availableThreadModel,
  buildModelOptions,
  resolveNewTaskModelSelection,
  savedThreadDefault,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

export function threadDefaultCatalog(
  target: ScopedMobileSettingsTarget,
  server: ServerConfig | null,
) {
  const { environment, projectId, settings, workspaceRoot, workspaceConfig } = target;
  const config = serverConfigForCwd(server, workspaceRoot ?? null);
  const requireMultipleRoots = workspaceConfigRequiresMultipleRoots(workspaceConfig);
  const options = () =>
    buildModelOptions(config, null, undefined, projectId, false, requireMultipleRoots);
  const { saved, resolved } = savedThreadDefault(settings, projectId);
  // Automatic defaults can name different accounts even when every saved value is null.
  const effective =
    resolved ??
    resolveNewTaskModelSelection({
      draftSelection: null,
      projectDefaultSelection: null,
      stickySelection: null,
      modelOptions: options(),
    });
  const available = (selection: SettingsModelSelection) =>
    availableThreadModel(config, projectId, selection, requireMultipleRoots);
  const resolvePick = (selection: SettingsModelSelection) =>
    selection.virtualModelId
      ? resolveVirtualModel({ ...settings, defaultModelSelection: selection }, selection)
      : selection;
  // The picker shows one catalog, but a virtual model can point at a different instance on each host.
  const singleRootOnly = requireMultipleRoots
    ? new Set(
        config?.providers.filter((p) => p.supportsMultipleRoots === false).map((p) => p.instanceId),
      )
    : null;
  return {
    label: environment.label,
    config,
    settings,
    options,
    model: { saved, effective },
    unavailable: config !== null && (!effective || !available(effective)),
    supportsRoots: (selection: SettingsModelSelection) =>
      !singleRootOnly?.has(resolvePick(selection).instanceId),
    providerForPick(selection: SettingsModelSelection) {
      const id = selection.virtualModelId;
      if (
        id &&
        !virtualModelFitsRole(settings, id, "defaultModelSelection", projectId, config?.providers)
      )
        return undefined;
      return available(resolvePick(selection));
    },
  };
}
