import { it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  type ServerProvider,
} from "@t3tools/contracts";
import { virtualModelReference } from "@t3tools/shared/virtualModels";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

const makeSnapshot = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  models: string[],
): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-09T00:00:00.000Z",
  models: models.map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
});

const makeProviderInstance = (
  snapshot: ServerProvider,
  onGenerateTitle: (
    model: string,
  ) => Effect.Effect<{ readonly title: string }, TextGenerationError>,
): ProviderInstance =>
  ({
    snapshot: { getSnapshot: Effect.succeed(snapshot) },
    textGeneration: {
      generateThreadTitle: (input: TextGeneration.ThreadTitleGenerationInput) =>
        onGenerateTitle(input.modelSelection.model),
    },
  }) as unknown as ProviderInstance;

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

it.effect(
  "cools down the primary virtual model for n seconds on error, switches to fallback, falls back to the session model on fallback failure, and retries primary after cooldown",
  () => {
    const primaryId = ProviderInstanceId.make("primary-gen");
    const fallbackId = ProviderInstanceId.make("codex");
    const sessionId = ProviderInstanceId.make("claudeAgent");
    const primaryModel = { instanceId: primaryId, model: "deepseek-v4.1-flash" };
    const fallbackModel = { instanceId: fallbackId, model: "gpt-5.4-mini" };
    const sessionModel = { instanceId: sessionId, model: "claude-sonnet-4-5" };

    const calls: string[] = [];
    let primaryShouldFail = true;
    let fallbackShouldFail = false;

    const fallbackInstance = makeProviderInstance(
      makeSnapshot(fallbackId, ProviderDriverKind.make("codex"), [fallbackModel.model]),
      (model) => {
        calls.push(`${fallbackId}:${model}`);
        return fallbackShouldFail
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateThreadTitle",
                detail: "Fallback rate limited",
              }),
            )
          : Effect.succeed({ title: "From fallback" });
      },
    );
    const sessionInstance = makeProviderInstance(
      makeSnapshot(sessionId, ProviderDriverKind.make("claudeAgent"), [sessionModel.model]),
      (model) => {
        calls.push(`${sessionId}:${model}`);
        return Effect.succeed({ title: "From session" });
      },
    );
    const instances = new Map<ProviderInstanceId, ProviderInstance>([
      [fallbackId, fallbackInstance],
      [sessionId, sessionInstance],
    ]);

    const settingsPatch = {
      textGenerators: {
        [primaryId]: {
          kind: "openaiCompatible" as const,
          label: "DeepSeek",
          apiKey: "key",
          enabled: true,
          baseUrl: "https://example.test/v1",
          model: primaryModel.model,
        },
      },
      virtualModels: {
        textGenerationModelSelection: {
          binding: primaryModel,
          fallbackBinding: fallbackModel,
          errorCooldownSeconds: 30,
        },
        sourceControlWriterModelSelection: {
          binding: "textGenerationModelSelection" as const,
        },
      },
      textGenerationModelSelection: virtualModelReference("textGenerationModelSelection"),
    };

    const generate = (
      service: TextGeneration.TextGeneration["Service"],
      virtualId = "textGenerationModelSelection",
    ) =>
      service.generateThreadTitle({
        cwd: "/unused",
        message: "Fix auth",
        modelSelection: virtualModelReference(virtualId),
        sessionModelSelection: sessionModel,
      });

    return Effect.gen(function* () {
      const service = yield* TextGeneration.make;

      // 1. Primary errors -> cools down for 30s and immediately switches to fallback.
      expect(yield* generate(service)).toEqual({ title: "From fallback" });
      expect(calls).toEqual([
        `${primaryId}:${primaryModel.model}`,
        `${fallbackId}:${fallbackModel.model}`,
      ]);

      // 2. Within cooldown (10s elapsed) -> skips primary and calls fallback directly.
      calls.length = 0;
      yield* TestClock.adjust("10 seconds");
      expect(yield* generate(service)).toEqual({ title: "From fallback" });
      expect(calls).toEqual([`${fallbackId}:${fallbackModel.model}`]);

      // 3. Inherited virtual model shares primary cooldown; when fallback fails -> switches to session model.
      calls.length = 0;
      fallbackShouldFail = true;
      yield* TestClock.adjust("10 seconds");
      expect(yield* generate(service, "sourceControlWriterModelSelection")).toEqual({
        title: "From session",
      });
      expect(calls).toEqual([
        `${fallbackId}:${fallbackModel.model}`,
        `${sessionId}:${sessionModel.model}`,
      ]);

      // 4. After 30s cooldown expires -> retries primary and resumes using it when healthy.
      calls.length = 0;
      primaryShouldFail = false;
      fallbackShouldFail = false;
      yield* TestClock.adjust("10 seconds");
      expect(yield* generate(service)).toEqual({ title: "From primary" });
      expect(calls).toEqual([`${primaryId}:${primaryModel.model}`]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(settingsPatch),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: (id) => Effect.succeed(instances.get(id)),
            listInstances: Effect.succeed([...instances.values()]),
          }),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () => Effect.die("unused"),
          }),
          Layer.mock(ProviderInstallationGate.ProviderInstallationGate)({
            execute: (_id, effect) => effect,
          }),
          Layer.mock(TextGenerators.TextGenerators)({
            runner: (id) =>
              id === primaryId
                ? Effect.succeed((req) => {
                    calls.push(`${primaryId}:${req.modelSelection.model}`);
                    return primaryShouldFail
                      ? Effect.fail(
                          new TextGenerationError({
                            operation: "generateThreadTitle",
                            detail: "Primary upstream 500",
                          }),
                        )
                      : Effect.succeed({ title: "From primary" });
                  })
                : Effect.undefined,
          }),
        ),
      ),
    );
  },
);

it.effect("falls back to session model without cooldown when errorCooldownSeconds is 0", () => {
  const primaryId = ProviderInstanceId.make("codex");
  const sessionId = ProviderInstanceId.make("claudeAgent");
  const primaryModel = { instanceId: primaryId, model: "gpt-5.4-mini" };
  const sessionModel = { instanceId: sessionId, model: "claude-sonnet-4-5" };

  const calls: string[] = [];
  const primaryInstance = makeProviderInstance(
    makeSnapshot(primaryId, ProviderDriverKind.make("codex"), [primaryModel.model]),
    (model) => {
      calls.push(`${primaryId}:${model}`);
      return Effect.fail(
        new TextGenerationError({ operation: "generateThreadTitle", detail: "Primary error" }),
      );
    },
  );
  const sessionInstance = makeProviderInstance(
    makeSnapshot(sessionId, ProviderDriverKind.make("claudeAgent"), [sessionModel.model]),
    (model) => {
      calls.push(`${sessionId}:${model}`);
      return Effect.succeed({ title: "From session" });
    },
  );
  const instances = new Map<ProviderInstanceId, ProviderInstance>([
    [primaryId, primaryInstance],
    [sessionId, sessionInstance],
  ]);

  const settingsPatch = {
    virtualModels: {
      textGenerationModelSelection: {
        binding: primaryModel,
        errorCooldownSeconds: 0,
      },
    },
    textGenerationModelSelection: virtualModelReference("textGenerationModelSelection"),
  };

  return Effect.gen(function* () {
    const service = yield* TextGeneration.make;
    const input = {
      cwd: "/unused",
      message: "Fix auth",
      modelSelection: virtualModelReference("textGenerationModelSelection"),
      sessionModelSelection: sessionModel,
    };

    expect(yield* service.generateThreadTitle(input)).toEqual({ title: "From session" });
    expect(yield* service.generateThreadTitle(input)).toEqual({ title: "From session" });
    // With 0s cooldown, primary is attempted again on each call before falling back to session model.
    expect(calls).toEqual([
      `${primaryId}:${primaryModel.model}`,
      `${sessionId}:${sessionModel.model}`,
      `${primaryId}:${primaryModel.model}`,
      `${sessionId}:${sessionModel.model}`,
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(settingsPatch),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: (id) => Effect.succeed(instances.get(id)),
          listInstances: Effect.succeed([...instances.values()]),
        }),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.die("unused"),
        }),
        Layer.mock(ProviderInstallationGate.ProviderInstallationGate)({
          execute: (_id, effect) => effect,
        }),
        Layer.mock(TextGenerators.TextGenerators)({
          runner: () => Effect.undefined,
        }),
      ),
    ),
  );
});
