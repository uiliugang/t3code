import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

it.effect("predicts the next message with a text generator without a provider instance", () =>
  Effect.gen(function* () {
    const service = yield* TextGeneration.make;
    const result = yield* service.generatePredictedMessage({
      cwd: "/unused",
      messages: [{ role: "user", text: "Please fix the bug" }],
      modelSelection: { instanceId: ProviderInstanceId.make("custom"), model: "test-model" },
    });
    expect(result).toEqual({ text: "Run the tests" });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({}),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
          listInstances: Effect.succeed([]),
        }),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.die("unused"),
        }),
        Layer.mock(ProviderInstallationGate.ProviderInstallationGate)({}),
        Layer.mock(TextGenerators.TextGenerators)({
          runner: () => Effect.succeed(() => Effect.succeed({ text: "Run the tests" })),
        }),
      ),
    ),
  ),
);
