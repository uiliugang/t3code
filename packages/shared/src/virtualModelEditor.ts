import {
  DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
  MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
  type ModelSelection as PhysicalModelSelection,
  type ServerProvider,
  type ServerSettings,
  type VirtualModel,
} from "@t3tools/contracts";
import type { UiTranslator } from "./uiLocale.ts";
import {
  inheritedModelRole,
  virtualModelName,
  resolveVirtualModel,
  virtualModelReference,
  virtualModelRoles,
  type VirtualModelRole,
} from "./virtualModels.ts";

export interface VirtualModelFallbackOptions {
  readonly fallbackBinding?: PhysicalModelSelection | null;
  readonly errorCooldownSeconds?: number | null;
}

export function physicalModelSelectionEquals(
  left: PhysicalModelSelection | null | undefined,
  right: PhysicalModelSelection | null | undefined,
): boolean {
  if (!left || !right) return (left ?? null) === (right ?? null);
  if (left.instanceId !== right.instanceId || left.model !== right.model) return false;
  const leftOptions = left.options ?? [];
  const rightOptions = right.options ?? [];
  if (leftOptions.length !== rightOptions.length) return false;
  return leftOptions.every(
    (option, index) =>
      option.id === rightOptions[index]?.id && option.value === rightOptions[index]?.value,
  );
}

export function virtualModelBindingEquals(
  left: VirtualModel["binding"] | undefined,
  right: VirtualModel["binding"] | undefined,
): boolean {
  if (typeof left === "string" || typeof right === "string") return left === right;
  return physicalModelSelectionEquals(left, right);
}

export function virtualModelUsage(settings: ServerSettings, id: string) {
  const referenced = (key: VirtualModelRole) =>
    key === id ||
    settings[key]?.virtualModelId === id ||
    ((key === "defaultModelSelection" || key === "reviewGuideModelSelection") &&
      Object.values(settings.projectSettingsOverrides).some(
        (project) => project[key]?.virtualModelId === id,
      ));
  const review = referenced("reviewGuideModelSelection");
  return {
    agent: review || referenced("defaultModelSelection") || referenced("fallbackModelSelection"),
    review,
  };
}

export function bindingEditError(
  settings: ServerSettings,
  id: string,
  name: string,
  binding: VirtualModel["binding"],
  t: UiTranslator,
  fallback?: VirtualModelFallbackOptions,
) {
  if (!name.trim()) return t("Enter a virtual model name.");
  if (
    Object.entries(settings.virtualModels ?? {}).some(
      ([key, entry]) => key !== id && (entry.name ?? virtualModelName(key, t)) === name.trim(),
    )
  )
    return t("This virtual model name is already in use.");
  if (typeof binding !== "string") {
    if (
      fallback?.fallbackBinding &&
      binding &&
      fallback.fallbackBinding.instanceId === binding.instanceId &&
      fallback.fallbackBinding.model === binding.model
    ) {
      return t("Fallback model must be different from the primary model.");
    }
    if (fallback && fallback.errorCooldownSeconds !== undefined) {
      const seconds = fallback.errorCooldownSeconds;
      if (
        seconds === null ||
        !Number.isInteger(seconds) ||
        seconds < 0 ||
        seconds > MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS
      ) {
        return t("Enter a whole number of seconds between 0 and {max}.", {
          max: MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
        });
      }
    }
    return null;
  }
  const virtualModels = { ...settings.virtualModels, [id]: { binding } };
  const cycle = [undefined, ...Object.values(settings.projectSettingsOverrides)].some((project) => {
    const unresolved = resolveVirtualModel(
      {
        ...settings,
        virtualModels,
        textGenerationModelSelection:
          project?.textGenerationModelSelection ?? settings.textGenerationModelSelection,
        sourceControlWriterModelSelection:
          project?.sourceControlWriterModelSelection === undefined
            ? settings.sourceControlWriterModelSelection
            : project.sourceControlWriterModelSelection,
      },
      virtualModelReference(id),
    ).virtualModelId;
    return unresolved !== undefined && virtualModels[unresolved]?.binding != null;
  });
  return cycle ? t("This binding would create an inheritance cycle.") : null;
}

export function virtualModelEditorParent(id: string, binding: VirtualModel["binding"] | undefined) {
  return typeof binding === "string" ? binding : inheritedModelRole(id);
}

export function virtualModelEdit(
  initial: VirtualModel | undefined,
  id: string,
  name: string,
  binding: VirtualModel["binding"],
  t: UiTranslator,
  fallback?: VirtualModelFallbackOptions,
) {
  const label = name.trim();
  const fallbackBinding =
    typeof binding !== "string" && fallback?.fallbackBinding ? fallback.fallbackBinding : undefined;
  const errorCooldownSeconds =
    typeof binding !== "string" &&
    fallback &&
    typeof fallback.errorCooldownSeconds === "number" &&
    (fallbackBinding !== undefined ||
      fallback.errorCooldownSeconds !== DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS ||
      initial?.errorCooldownSeconds !== undefined)
      ? fallback.errorCooldownSeconds
      : undefined;
  const save: VirtualModel = {
    ...(virtualModelRoles.some((role) => role === id) && label === virtualModelName(id, t)
      ? {}
      : { name: label }),
    binding,
    ...(fallbackBinding !== undefined ? { fallbackBinding } : {}),
    ...(errorCooldownSeconds !== undefined ? { errorCooldownSeconds } : {}),
  };
  return initial ? { expected: initial, save } : save;
}

function formatPhysicalBinding(
  settings: ServerSettings,
  value: PhysicalModelSelection,
  providers: readonly ServerProvider[],
) {
  return [
    settings.textGenerators[value.instanceId]?.label ??
      providers.find((p) => p.instanceId === value.instanceId)?.displayName ??
      value.instanceId,
    value.model,
    ...(value.options ?? []).map((o) => `${o.id}: ${o.value}`),
  ].join(" · ");
}

export function virtualModelDescription(
  settings: ServerSettings,
  id: string,
  providers: readonly ServerProvider[],
  t: UiTranslator,
) {
  const entry = settings.virtualModels?.[id];
  const binding = entry?.binding;
  const value = resolveVirtualModel(settings, virtualModelReference(id));
  if (!binding || value.virtualModelId) return t("Not bound");
  if (typeof binding === "string") return settingModelLabel(settings, binding, providers, t, true);
  const primary = formatPhysicalBinding(settings, value, providers);
  if (entry?.fallbackBinding) {
    const fallback = formatPhysicalBinding(settings, entry.fallbackBinding, providers);
    const seconds = entry.errorCooldownSeconds ?? DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS;
    return seconds > 0
      ? t("{primary} · Fallback: {fallback} ({seconds}s)", { primary, fallback, seconds })
      : t("{primary} · Fallback: {fallback}", { primary, fallback });
  }
  if (entry?.errorCooldownSeconds !== undefined && entry.errorCooldownSeconds > 0) {
    return t("{primary} · Cooldown: {seconds}s", {
      primary,
      seconds: entry.errorCooldownSeconds,
    });
  }
  return primary;
}

export function settingModelLabel(
  settings: ServerSettings,
  role: VirtualModelRole,
  providers: readonly ServerProvider[],
  t: UiTranslator,
  inherited = false,
) {
  let key = role;
  const visited = new Set<string>();
  while (!visited.has(key)) {
    visited.add(key);
    const selected = settings[key];
    const id = selected?.virtualModelId;
    const alias = id ? settings.virtualModels?.[id] : null;
    const parent = selected === null ? inheritedModelRole(key) : null;
    if (parent) {
      key = parent;
      inherited = true;
      continue;
    }
    if (id) {
      const name = t("{name} virtual model", { name: alias?.name ?? virtualModelName(id, t) });
      return inherited ? t("Inherit ({model})", { model: name }) : name;
    }
    if (!selected) return t(key === "fallbackModelSelection" ? "None" : "Automatic");
    const name =
      providers
        .find((p) => p.instanceId === selected.instanceId)
        ?.models.find((m) => m.slug === selected.model)?.name ?? selected.model;
    return inherited ? t("Inherit ({model})", { model: name }) : name;
  }
  return t("Not bound");
}
