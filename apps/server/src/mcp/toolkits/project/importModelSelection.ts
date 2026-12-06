import {
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import type { ResolvedProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

/**
 * A selection a move carries. Besides the canonical fields it may still name the source
 * driver, which lets a target map a custom instance id (BYOK UUIDs differ per machine) onto
 * an instance of the same driver.
 */
export interface ImportedModelSelection extends ModelSelection {
  readonly provider?: string;
}

export interface ResolvedImportedModelSelection {
  readonly modelSelection: ModelSelection;
  readonly remapped: boolean;
}

type UsableProvider = (provider: ServerProvider) => boolean;

const supportsModel = (provider: ServerProvider, slug: string): boolean =>
  provider.models.length === 0 || provider.models.some((model) => model.slug === slug);

const defaultModelOf = (provider: ServerProvider) =>
  provider.models.find((model) => model.isDefault) ?? provider.models[0];

const usableProvider =
  (settings: ServerSettings | undefined, projectId: ProjectId): UsableProvider =>
  (provider) =>
    provider.enabled &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    isProviderAvailable(provider) &&
    (settings === undefined ||
      resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId));

const selectionOf = (
  provider: ServerProvider,
  model: string,
  options?: ModelSelection["options"],
): ModelSelection => ({
  instanceId: provider.instanceId,
  model,
  ...(options === undefined ? {} : { options }),
});

/**
 * The moved options the destination instance still declares for this model. A target that
 * advertises no descriptors cannot be assumed to accept any, so a cross-instance move drops
 * them: passing an unknown option fails when the agent starts.
 */
const compatibleOptionsFor = (
  provider: ServerProvider,
  modelSlug: string,
  options: ModelSelection["options"],
): ModelSelection["options"] | undefined => {
  if (options === undefined) return undefined;
  // Only a model declares option descriptors; the provider itself does not.
  const model = provider.models.find((candidate) => candidate.slug === modelSlug);
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  if (descriptors.length === 0) return undefined;
  const ids = new Set(descriptors.map((descriptor) => descriptor.id));
  const kept = options.filter((option) => ids.has(option.id));
  return kept.length === 0 ? undefined : kept;
};

/**
 * The driver the moved selection came from. A caller that names it wins; otherwise a matching
 * local instance or a driver-kind instance id names it. Failing both, a model offered by exactly
 * one driver on this machine is the only plausible source, so that driver is used.
 */
const sourceDriverOf = (
  requested: ImportedModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  isUsable: UsableProvider,
): string | undefined => {
  if (typeof requested.provider === "string" && requested.provider.length > 0)
    return requested.provider;
  const sameInstance = providers.find((provider) => provider.instanceId === requested.instanceId);
  if (sameInstance !== undefined) return String(sameInstance.driver);
  const driverNamedByInstance = providers.find(
    (provider) =>
      String(provider.driver) === String(requested.instanceId) ||
      String(requested.instanceId).startsWith(`${provider.driver}_`),
  );
  if (driverNamedByInstance !== undefined) return String(driverNamedByInstance.driver);
  const drivers = new Set(
    providers
      .filter(
        (provider) =>
          isUsable(provider) && provider.models.some((model) => model.slug === requested.model),
      )
      .map((provider) => String(provider.driver)),
  );
  return drivers.size === 1 ? [...drivers][0] : undefined;
};

/**
 * Maps a moved selection onto a provider here, falling back through the destination's defaults.
 * With no usable provider the request passes through unchanged so the caller reports it.
 */
export function resolveImportedModelSelection(input: {
  readonly requested: ImportedModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: ServerSettings;
  readonly projectSettings?: ResolvedProjectSettings;
  readonly projectId: ProjectId;
  readonly now: number;
}): ResolvedImportedModelSelection {
  // An uninitialized environment reports no providers; keep its selection so tests and setup
  // flows see exactly what was requested.
  if (input.providers.length === 0) return { modelSelection: input.requested, remapped: false };

  const isUsable = usableProvider(input.settings, input.projectId);
  const usable = input.providers.filter(isUsable);

  // 1. The very same instance still offers the model.
  const exact = usable.find(
    (provider) =>
      provider.instanceId === input.requested.instanceId &&
      supportsModel(provider, input.requested.model),
  );
  if (exact !== undefined) return { modelSelection: input.requested, remapped: false };

  const driver = sourceDriverOf(input.requested, input.providers, isUsable);

  // 2. Another instance of the same driver offers the same model; only the instance id differs.
  if (driver !== undefined) {
    const sameModel =
      usable.find(
        (provider) =>
          String(provider.driver) === driver &&
          provider.instanceId !== input.requested.instanceId &&
          provider.models.some((model) => model.slug === input.requested.model),
      ) ??
      usable.find(
        (provider) =>
          String(provider.driver) === driver &&
          provider.instanceId !== input.requested.instanceId &&
          provider.models.length === 0,
      );
    if (sameModel !== undefined)
      return {
        modelSelection: selectionOf(
          sameModel,
          input.requested.model,
          compatibleOptionsFor(sameModel, input.requested.model, input.requested.options),
        ),
        remapped: true,
      };
  }

  // 3. The same instance exists but no longer offers the model; use its default model.
  const sameInstance = usable.find(
    (provider) => provider.instanceId === input.requested.instanceId,
  );
  const sameInstanceDefault = sameInstance === undefined ? undefined : defaultModelOf(sameInstance);
  if (sameInstance !== undefined && sameInstanceDefault !== undefined)
    return {
      modelSelection: selectionOf(sameInstance, sameInstanceDefault.slug),
      remapped: true,
    };

  // 4. Another instance of the same driver, with its default model.
  if (driver !== undefined) {
    for (const provider of usable) {
      const model = defaultModelOf(provider);
      if (String(provider.driver) === driver && model !== undefined)
        return { modelSelection: selectionOf(provider, model.slug), remapped: true };
    }
  }

  // 5. The target project's configured default or fallback model.
  const projectDefaults = input.projectSettings?.settings;
  if (projectDefaults !== undefined) {
    const { selection } = resolveNewThreadModelSelection({
      defaultSelection: projectDefaults.defaultModelSelection,
      fallbackSelection: projectDefaults.fallbackModelSelection,
      providers: input.providers,
      ...(input.settings === undefined ? {} : { settings: input.settings }),
      projectId: input.projectId,
      now: input.now,
    });
    if (selection !== null) {
      const provider = usable.find(
        (candidate) =>
          candidate.instanceId === selection.instanceId &&
          supportsModel(candidate, selection.model),
      );
      if (provider !== undefined)
        return {
          modelSelection: selectionOf(provider, selection.model, selection.options),
          remapped: true,
        };
    }
  }

  // 6. Any usable provider, with its default model.
  for (const provider of usable) {
    const model = defaultModelOf(provider);
    if (model !== undefined)
      return { modelSelection: selectionOf(provider, model.slug), remapped: true };
  }

  // 7. Nothing on this machine can run: hand the selection back for the caller to report.
  return { modelSelection: input.requested, remapped: false };
}
