import {
  type ProviderInstanceId,
  type ServerProviderModel,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { foldSearchText } from "@t3tools/shared/path";
import { type M, msg, part, plural } from "gt-i18n";

import { sortModelsForProviderInstance } from "./modelOrdering.ts";
import { isReasoningControl } from "./modelTraits.ts";

const FILTER_THRESHOLD = 8;

const PROVIDER_ALIAS_SLUGS = new Set(["default", "auto"]);

const hasReasoningControl = (model: ServerProviderModel): boolean =>
  (model.capabilities?.optionDescriptors ?? []).some(isReasoningControl);

// Reasoning is the norm, so only its absence is labeled, and only when other models have it.
// Custom and null capabilities are fallbacks or user-written, not discovered, so they prove nothing.
// Alias slugs ("default", Cursor's "auto") defer to the provider's own model choice, so reasoning is unknown.
export function describeModelCapabilities(
  model: ServerProviderModel,
  flagMissingReasoning: boolean,
  resolve: M,
): string[] {
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const labels: string[] = [];
  const hasFastMode = descriptors.some(
    (descriptor) =>
      descriptor.id === "fastMode" ||
      (descriptor.id === "serviceTier" &&
        descriptor.type === "select" &&
        descriptor.options.some((option) => option.id === "fast" || option.label === "Fast")),
  );
  if (hasFastMode) labels.push(resolve(msg("Fast mode")));
  if (
    flagMissingReasoning &&
    !model.isCustom &&
    model.capabilities &&
    !PROVIDER_ALIAS_SLUGS.has(model.slug) &&
    !hasReasoningControl(model)
  ) {
    labels.push(resolve(msg("No reasoning")));
  }
  return labels;
}

/** The provider's reported models and the saved custom ones, which it may not report yet. */
export function providerModelsForDisplay(
  liveModels: ReadonlyArray<ServerProviderModel> | undefined,
  customModels: ReadonlyArray<CustomModelDefinition>,
  includeCustomModels = true,
): ReadonlyArray<ServerProviderModel> {
  const overrides = new Map(customModels.map((entry) => [entry.slug, entry]));
  const serverModels = (liveModels ?? [])
    .filter((model) => !model.isCustom)
    .map((model) => {
      const override = overrides.get(model.slug);
      return override
        ? {
            ...model,
            name: override.name === override.slug ? model.name : override.name,
            capabilities: override.capabilities ?? model.capabilities,
          }
        : model;
    });
  if (!includeCustomModels) return serverModels;
  const serverSlugs = new Set(serverModels.map((model) => model.slug));
  const liveCustom = new Map(
    (liveModels ?? []).flatMap((model) => (model.isCustom ? [[model.slug, model] as const] : [])),
  );
  return [
    ...serverModels,
    ...customModels
      .filter(({ slug }) => !serverSlugs.has(slug))
      .map(({ slug, name, capabilities }) => ({
        slug,
        name,
        isCustom: true,
        capabilities: capabilities ?? liveCustom.get(slug)?.capabilities ?? null,
      })),
  ];
}

export type ProviderModelGroup = "favorite" | "visible" | "hidden";

export interface ListedModel {
  readonly model: ServerProviderModel;
  readonly group: ProviderModelGroup;
  /** Left out of the model picker. A custom model always shows there. */
  readonly hidden: boolean;
}

export interface ProviderModelLists {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
}

/** Favorites, then the shown models, then the hidden ones, each in the saved order. */
export function listProviderModels(
  { models, hiddenModels, favoriteModels, modelOrder }: ProviderModelLists,
  /** Keeps a model toggled on its own in its group: true for hidden. */
  held: ReadonlyMap<string, boolean>,
  filter: string,
) {
  const hidden = new Set(hiddenModels);
  const favorites = new Set(favoriteModels);
  const reported = new Set(models.map((model) => model.slug));
  // A favorite the provider no longer reports (disabled, signed out, model removed)
  // still needs a row, or its star could never be cleared.
  const unreported = favoriteModels.flatMap((slug): ServerProviderModel[] =>
    reported.has(slug) ? [] : [{ slug, name: slug, isCustom: false, capabilities: null }],
  );
  const placed = sortModelsForProviderInstance([...models, ...unreported], { modelOrder }).map(
    (model): ListedModel => ({
      model,
      hidden: !model.isCustom && hidden.has(model.slug),
      group: favorites.has(model.slug)
        ? "favorite"
        : !model.isCustom && (held.get(model.slug) ?? hidden.has(model.slug))
          ? "hidden"
          : "visible",
    }),
  );
  const rows = (["favorite", "visible", "hidden"] as const).flatMap((group) =>
    placed.filter((row) => row.group === group),
  );
  const builtIn = models.filter((model) => !model.isCustom);
  const filterable = models.length > FILTER_THRESHOLD;
  const needle = foldSearchText(filter.trim());
  const filtering = filterable && needle.length > 0;
  return {
    rows,
    /** The rows the filter leaves. */
    shown: filtering
      ? rows.filter(
          ({ model }) =>
            foldSearchText(model.name).includes(needle) ||
            foldSearchText(model.slug).includes(needle),
        )
      : rows,
    filterable,
    filtering,
    builtIn,
    allBuiltInHidden: builtIn.length > 0 && builtIn.every(({ slug }) => hidden.has(slug)),
    favoriteCount: rows.filter(({ group }) => group === "favorite").length,
    hiddenCount: rows.filter((row) => row.hidden).length,
    flagMissingReasoning: models.some(hasReasoningControl),
  };
}

export type ProviderModelListing = ReturnType<typeof listProviderModels>;

/** The order to save with a model moved to `to` within its group, or null when it can't move. */
export function moveProviderModel(
  rows: ReadonlyArray<ListedModel>,
  slug: string,
  to: number | "up" | "down",
): ReadonlyArray<string> | null {
  const from = rows.findIndex(({ model }) => model.slug === slug);
  const group = rows[from]?.group;
  const start = rows.findIndex((row) => row.group === group);
  const target = to === "up" ? from - 1 : to === "down" ? from + 1 : start + to;
  if (from < 0 || target === from || target < 0 || rows[target]?.group !== group) return null;
  const order = rows.map(({ model }) => model.slug);
  order.splice(target, 0, ...order.splice(from, 1));
  return order;
}

/** "40 models · 3 favorites · 28 hidden" */
export function providerModelCounts(
  models: ReadonlyArray<ServerProviderModel>,
  { favoriteCount, hiddenCount }: ProviderModelListing,
  resolve: M,
): string {
  return [
    msg`${plural(
      { count: models.length },
      {
        one: part`${{ count: models.length }} model`,
        other: part`${{ count: models.length }} models`,
      },
    )}`,
    ...(favoriteCount > 0
      ? [
          msg`${plural(
            { count: favoriteCount },
            {
              one: part`${{ count: favoriteCount }} favorite`,
              other: part`${{ count: favoriteCount }} favorites`,
            },
          )}`,
        ]
      : []),
    ...(hiddenCount > 0
      ? [msg`${plural({ count: hiddenCount }, { other: part`${{ count: hiddenCount }} hidden` })}`]
      : []),
  ]
    .map((text) => resolve(text))
    .join(" · ");
}

type SavedModelLists = Pick<ServerSettings, "favorites" | "providerModelPreferences">;

/** A change to the saved lists, shown at once and until the environment's settings catch up. */
export interface ModelPreferenceWrite {
  readonly patch: ServerSettingsPatch;
  /** The settings as they were when the environment took it, or null while it's on its way. */
  readonly saved: SavedModelLists | null;
}

/** Drops what the settings have shown since. Returns `writes` itself when nothing did. */
export function outstandingModelWrites(
  writes: ReadonlyArray<ModelPreferenceWrite>,
  settings: SavedModelLists,
): ReadonlyArray<ModelPreferenceWrite> {
  const waiting = writes.filter(
    ({ saved }) =>
      saved === null ||
      (saved.favorites === settings.favorites &&
        saved.providerModelPreferences === settings.providerModelPreferences),
  );
  return waiting.length === writes.length ? writes : waiting;
}

/** Notes the reply. A write that failed, with null settings, is dropped: the old lists show again. */
export const settleModelWrite = (
  writes: ReadonlyArray<ModelPreferenceWrite>,
  patch: ServerSettingsPatch,
  saved: SavedModelLists | null,
): ReadonlyArray<ModelPreferenceWrite> =>
  writes.flatMap((write) =>
    write.patch !== patch ? [write] : saved === null ? [] : [{ patch, saved }],
  );

export const hideModelsPatch = (
  provider: ProviderInstanceId,
  models: ReadonlyArray<string>,
  hidden: boolean,
): ServerSettingsPatch => ({
  setModelsHidden: models.map((model) => ({ provider, model, hidden })),
});
