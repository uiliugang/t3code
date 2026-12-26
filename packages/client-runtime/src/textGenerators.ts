import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ServerSettings,
  type TextGeneratorConfig,
  type TextGeneratorKind,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource, msg } from "gt-i18n";

import { providerClients } from "./providerClients.ts";
import type { AtomCommand } from "./state/runtime.ts";

export interface TextGeneratorPreset {
  readonly id: "openai" | "openrouter" | "anthropic" | "custom";
  readonly label: string;
  readonly kind: TextGeneratorKind;
  /** Empty for a custom server, whose URL the user enters. */
  readonly baseUrl: string;
}

export const TEXT_GENERATOR_PRESETS: ReadonlyArray<TextGeneratorPreset> = [
  { id: "openai", label: "OpenAI", kind: "openaiCompatible", baseUrl: "https://api.openai.com/v1" },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openaiCompatible",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
  },
  {
    id: "custom",
    label: msg("Custom (OpenAI-compatible)"),
    kind: "openaiCompatible",
    baseUrl: "",
  },
];

export function textGeneratorDisplayName(
  config: TextGeneratorConfig,
  resolve: M = mSource,
): string {
  if (config.label) return config.label;
  const preset = TEXT_GENERATOR_PRESETS.find(
    (candidate) => candidate.baseUrl === config.baseUrl && candidate.kind === config.kind,
  );
  if (preset) return resolve(preset.label);
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return config.baseUrl;
  }
}

/**
 * The service a text generator reaches, which picks its picker icon. It stands in for the driver
 * kind in picker entries only, so generators of one service share an icon and get instance badges.
 */
export function textGeneratorBrand(config: Pick<TextGeneratorConfig, "kind" | "baseUrl">) {
  if (config.kind === "anthropic") return ProviderDriverKind.make("anthropic");
  let url: URL | null = null;
  try {
    url = new URL(config.baseUrl);
  } catch {}
  const host = url?.hostname ?? "";
  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
    return ProviderDriverKind.make("openrouter");
  }
  if (host === "api.openai.com") return ProviderDriverKind.make("openai");
  if (url?.port === "11434" || host.includes("ollama")) return ProviderDriverKind.make("ollama");
  return ProviderDriverKind.make("openaiCompatible");
}

/**
 * A new text generator id. Selections name a text generator by the same id as a provider
 * instance, so it must not match a configured instance, a driver's default instance, or
 * another text generator.
 */
export function nextTextGeneratorId(
  base: string,
  settings: Pick<ServerSettings, "providerInstances" | "textGenerators">,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId">>,
): ProviderInstanceId {
  const taken = new Set<string>([
    ...Object.keys(settings.providerInstances),
    ...Object.keys(settings.textGenerators),
    ...providers.map((provider) => provider.instanceId),
    ...providerClients.definitions.map((definition) => definition.driverKind),
  ]);
  let id = base;
  for (let suffix = 2; taken.has(id); suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return ProviderInstanceId.make(id);
}

type ListModelsTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: ListTextGeneratorModelsInput;
};

type ModelsKey = readonly [
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  // The connection settings, so editing them asks again instead of reusing a stale list.
  kind: TextGeneratorKind,
  baseUrl: string,
  apiKey: TextGeneratorConfig["apiKey"],
  model: TextGeneratorConfig["model"],
];

export const textGeneratorModelsKey = (
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  { kind, baseUrl, apiKey, model }: TextGeneratorConfig,
): string => JSON.stringify([environmentId, id, kind, baseUrl, apiKey, model] satisfies ModelsKey);

/** Each saved generator's model list, by `textGeneratorModelsKey`. */
export function createTextGeneratorModelAtoms<E>(
  command: AtomCommand<ListModelsTarget, ListTextGeneratorModelsResult, E>,
) {
  const refreshCountAtom = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel(`text-generator-refresh:${key}`)),
  );
  const modelsAtom = Atom.family((key: string) => {
    const [environmentId, id] = JSON.parse(key) as ModelsKey;
    return Atom.make((get) => {
      // Read again after a refresh; the server's cache already holds the new list by then.
      get(refreshCountAtom(`${environmentId}:${id}`));
      return command
        .run(get.registry, { environmentId, input: { id } })
        .pipe(Effect.map(({ models }) => models));
    }).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`text-generator-models:${key}`));
  });
  return {
    modelsAtom,
    /** The lists for a JSON array of keys, in its order. */
    catalogAtom: Atom.family((keys: string) =>
      Atom.make((get) =>
        (JSON.parse(keys) as ReadonlyArray<string>).map((key) => get(modelsAtom(key))),
      ).pipe(Atom.withLabel(`text-generator-catalog:${keys}`)),
    ),
    /**
     * Has open lists ask the server again. Needed after a saved key changes: clients only see the
     * redaction marker, so the key does not change with it.
     */
    reread: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      id: ProviderInstanceId,
    ) => {
      const atom = refreshCountAtom(`${environmentId}:${id}`);
      registry.set(atom, registry.get(atom) + 1);
    },
  };
}
