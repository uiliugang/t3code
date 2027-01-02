import {
  DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
  type EnvironmentId,
  ProviderInstanceId,
  type ModelSelection as PhysicalModelSelection,
  type ProjectId,
  type ProviderOptionSelections,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  type SettingsModelSelection as ModelSelection,
  type ProjectSettingsOverrides,
  type ServerSettings,
  type VirtualModel,
  type ServerProvider,
} from "@t3tools/contracts";

export const virtualModelRoles = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const;
export type VirtualModelRole = (typeof virtualModelRoles)[number];
const roleNames = {
  defaultModelSelection: "Default",
  fallbackModelSelection: "Fallback",
  textGenerationModelSelection: "Text generation",
  sourceControlWriterModelSelection: "Source control writer",
  reviewGuideModelSelection: "Review guide",
  speechPostProcessingModelSelection: "Voice cleanup",
} satisfies Record<VirtualModelRole, string>;
export function virtualModelName(id: string, t: (s: string) => string) {
  return Object.hasOwn(roleNames, id) ? t(roleNames[id as VirtualModelRole]) : id;
}
export function inheritedModelRole(key: string) {
  if (key === "reviewGuideModelSelection") return "sourceControlWriterModelSelection";
  if (key === "sourceControlWriterModelSelection" || key === "speechPostProcessingModelSelection")
    return "textGenerationModelSelection";
  return null;
}

export function virtualModelReference(id: string): ModelSelection {
  return { virtualModelId: id, instanceId: ProviderInstanceId.make("t3-virtual"), model: id };
}

export function virtualModelFitsRole(
  settings: ServerSettings,
  id: string,
  role: VirtualModelRole,
  projectId: ProjectId | null = null,
  providers?: readonly ServerProvider[],
) {
  if (!settings.virtualModels?.[id]) return false;
  const ref = virtualModelReference(id);
  const resolved = resolveVirtualModel({ ...settings, [role]: ref }, ref);
  if (resolved.virtualModelId)
    return settings.virtualModels[resolved.virtualModelId]?.binding == null;
  const instance = resolved.instanceId;
  const agent =
    role === "defaultModelSelection" ||
    role === "fallbackModelSelection" ||
    role === "reviewGuideModelSelection";
  if (
    !(agent ? resolveProjectProviderInstanceEnabled : resolveTextGenerationSelectionEnabled)(
      settings,
      projectId,
      instance,
    )
  )
    return false;
  if (settings.textGenerators[instance]) return !agent;
  const provider = providers?.find((p) => p.instanceId === instance);
  const driver = provider?.driver ?? settings.providerInstances[instance]?.driver ?? instance;
  if (role === "reviewGuideModelSelection") return driver === "codex" || driver === "claudeAgent";
  return (
    agent ||
    (provider?.supportsTextGeneration !== false &&
      provider?.models.find((m) => m.slug === resolved.model)?.supportsTextGeneration !== false)
  );
}

export function projectVirtualModels(settings: ProjectSettingsOverrides, source: ServerSettings) {
  const ids = new Set(
    [
      settings.defaultModelSelection,
      settings.textGenerationModelSelection,
      settings.sourceControlWriterModelSelection,
      settings.reviewGuideModelSelection,
    ].flatMap((s) => (s?.virtualModelId ? [s.virtualModelId] : [])),
  );
  return Object.fromEntries(
    [...ids].map((id) => [id, source.virtualModels?.[id] ?? { binding: null }]),
  );
}

export function bindingProviders(models: ServerSettings["virtualModels"]) {
  return Object.values(models ?? {}).flatMap(({ binding, fallbackBinding, targets }) => [
    ...(binding && typeof binding !== "string" ? [binding.instanceId] : []),
    ...(fallbackBinding ? [fallbackBinding.instanceId] : []),
    ...(targets ?? []).flatMap((target) =>
      target.environmentId === undefined ? [target.instanceId] : [],
    ),
  ]);
}

export function migrateVirtualModels(
  settings: ServerSettings,
  policyPaths: readonly string[] = [],
): ServerSettings {
  if (settings.virtualModels != null) return settings;
  const virtualModels: Record<string, VirtualModel> = {};
  const next = { ...settings, virtualModels };
  for (const key of virtualModelRoles) {
    const binding = settings[key] ?? inheritedModelRole(key);
    virtualModels[key] = { binding };
    if (binding !== null && !policyPaths.some((path) => path === key || path.startsWith(`${key}.`)))
      next[key] = virtualModelReference(key);
  }
  return next;
}

export interface ResolvedVirtualModelTarget {
  readonly selection: ModelSelection;
  readonly virtualModelId: string | null;
  readonly fallbackBinding: PhysicalModelSelection | null;
  readonly errorCooldownSeconds: number;
}

export interface ResolvedModelTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly options?: ProviderOptionSelections;
  readonly weight: number;
}

export function virtualModelTargets(
  entry: VirtualModel,
  ownerEnvironmentId: EnvironmentId,
): ReadonlyArray<ResolvedModelTarget> {
  if (entry.targets !== undefined) {
    return entry.targets.map((target) => ({
      environmentId: target.environmentId ?? ownerEnvironmentId,
      instanceId: target.instanceId,
      model: target.model,
      ...(target.options !== undefined ? { options: target.options } : {}),
      weight: target.weight ?? 1,
    }));
  }
  const targets: Array<ResolvedModelTarget> = [];
  if (entry.binding && typeof entry.binding !== "string") {
    targets.push({
      environmentId: ownerEnvironmentId,
      instanceId: entry.binding.instanceId,
      model: entry.binding.model,
      ...(entry.binding.options !== undefined ? { options: entry.binding.options } : {}),
      weight: 1,
    });
  }
  if (entry.fallbackBinding) {
    targets.push({
      environmentId: ownerEnvironmentId,
      instanceId: entry.fallbackBinding.instanceId,
      model: entry.fallbackBinding.model,
      ...(entry.fallbackBinding.options !== undefined
        ? { options: entry.fallbackBinding.options }
        : {}),
      weight: 1,
    });
  }
  return targets;
}

function hasOnlyRemoteTargets(
  entry: VirtualModel | undefined,
  currentEnvironmentId?: EnvironmentId,
): boolean {
  const targets = entry?.targets;
  if (targets === undefined) return false;
  if (targets.length === 0) return true;
  return targets.every(
    (target) =>
      target.environmentId !== undefined &&
      (currentEnvironmentId === undefined || target.environmentId !== currentEnvironmentId),
  );
}

export function resolveVirtualModelTarget(
  settings: ServerSettings,
  selection: ModelSelection,
  currentEnvironmentId?: EnvironmentId,
): ResolvedVirtualModelTarget {
  if (!selection.virtualModelId) {
    return {
      selection,
      virtualModelId: null,
      fallbackBinding: null,
      errorCooldownSeconds: 0,
    };
  }
  let current = selection;
  const seen = new Set<string>();
  while (current.virtualModelId) {
    const id = current.virtualModelId;
    if (seen.has(id)) {
      return {
        selection: current,
        virtualModelId: id,
        fallbackBinding: null,
        errorCooldownSeconds: 0,
      };
    }
    seen.add(id);
    const entry = settings.virtualModels?.[id];
    const binding = entry?.binding;
    if (!binding || hasOnlyRemoteTargets(entry, currentEnvironmentId)) {
      return {
        selection: current,
        virtualModelId: id,
        fallbackBinding: null,
        errorCooldownSeconds: 0,
      };
    }
    if (typeof binding === "string") {
      current = settings[binding] ?? settings.textGenerationModelSelection;
    } else {
      return {
        selection: binding,
        virtualModelId: id,
        fallbackBinding: entry.fallbackBinding ?? null,
        errorCooldownSeconds:
          entry.errorCooldownSeconds ?? DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
      };
    }
  }
  return {
    selection: current,
    virtualModelId: null,
    fallbackBinding: null,
    errorCooldownSeconds: 0,
  };
}

/** Keep the unresolved ID so a missing binding never turns into automatic selection. */
export function resolveVirtualModel(
  settings: ServerSettings,
  selection: ModelSelection,
  currentEnvironmentId?: EnvironmentId,
): ModelSelection;
export function resolveVirtualModel(
  settings: ServerSettings,
  selection: ModelSelection | null,
  currentEnvironmentId?: EnvironmentId,
): ModelSelection | null;
export function resolveVirtualModel(
  settings: ServerSettings,
  selection: ModelSelection | null,
  currentEnvironmentId?: EnvironmentId,
): ModelSelection | null {
  if (!selection?.virtualModelId) return selection;
  let current = selection;
  const seen = new Set<string>();
  while (current.virtualModelId) {
    const id = current.virtualModelId;
    if (seen.has(id)) return current;
    seen.add(id);
    const entry = settings.virtualModels?.[id];
    const binding = entry?.binding;
    if (!binding || hasOnlyRemoteTargets(entry, currentEnvironmentId)) return current;
    if (typeof binding === "string")
      current = settings[binding] ?? settings.textGenerationModelSelection;
    else current = binding;
  }
  return current;
}
