import { describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  ProviderDriverKind,
  resolvePromptSuggestionPreference,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  composerPredictionKey,
  createComposerPredictionController,
  resolveComposerPredictionSource,
} from "./composerPrediction.ts";

const target = {
  environmentId: EnvironmentId.make("one"),
  threadId: ThreadId.make("thread"),
  sourceRunId: RunId.make("run"),
};

describe("composer predictions", () => {
  it.each([
    ["codex", true, true, "native"],
    ["claudeAgent", true, true, "native"],
    ["codex", false, true, "text-generation"],
    ["opencode", true, true, "text-generation"],
    ["opencode", true, false, null],
    ["claudeAgent", true, false, "native"],
    ["codex", false, false, null],
  ] as const)(
    "selects one source for %s with native %s and text generation %s",
    (driver, nativeEnabled, textGenerationEnabled, expected) => {
      expect(
        resolveComposerPredictionSource({
          driver: ProviderDriverKind.make(driver),
          nativeEnabled,
          textGenerationEnabled,
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ["codex", true, "text-generation", "text-generation"],
    ["claudeAgent", false, "native", null],
    ["codex", false, "text-generation", null],
    ["opencode", true, "native", null],
    ["claudeAgent", true, "native", "native"],
  ] as const)(
    "honors the selected source for %s when enabled is %s and source is %s",
    (driver, enabled, source, expected) => {
      expect(
        resolveComposerPredictionSource({
          driver: ProviderDriverKind.make(driver),
          nativeEnabled: true,
          textGenerationEnabled: true,
          preference: { enabled, source },
        }),
      ).toBe(expected);
    },
  );

  it("keeps the source of a saved disabled preference and reads legacy preferences", () => {
    expect(
      resolvePromptSuggestionPreference(
        {
          promptSuggestionsEnabled: true,
          promptSuggestionPreference: { enabled: false, source: "text-generation" },
        },
        true,
      ),
    ).toEqual({ enabled: false, source: "text-generation" });
    expect(resolvePromptSuggestionPreference({ promptSuggestionsEnabled: false }, true)).toEqual({
      enabled: true,
      source: "text-generation",
    });
  });

  it("hides late results while disabled and reuses them when enabled again", async () => {
    const pending = Promise.withResolvers<string | null>();
    const request = vi.fn(() => pending.promise);
    const controller = createComposerPredictionController(request);
    controller.update(null);
    expect(request).not.toHaveBeenCalled();
    controller.update(target);
    controller.update({ ...target });
    expect(request).toHaveBeenCalledTimes(1);
    controller.update(null);
    pending.resolve("Run the focused checks");
    await pending.promise;
    expect(controller.getSnapshot().text).toBeNull();
    controller.update(target);
    expect(request).toHaveBeenCalledTimes(1);
    await pending.promise;
    expect(controller.getSnapshot().text).toBe("Run the focused checks");
  });

  it("keeps environments and source runs separate and ignores a late result", async () => {
    const old = Promise.withResolvers<string | null>();
    const next = Promise.withResolvers<string | null>();
    const request = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const controller = createComposerPredictionController(request);
    const other = {
      ...target,
      environmentId: EnvironmentId.make("two"),
      sourceRunId: RunId.make("new"),
    };
    controller.update(target);
    controller.update(other);
    next.resolve("解释一下测试结果");
    await next.promise;
    old.resolve("stale");
    await old.promise;
    expect(controller.getSnapshot()).toEqual({
      key: composerPredictionKey(other),
      text: "解释一下测试结果",
    });
    controller.dismiss(composerPredictionKey(other));
    expect(controller.getSnapshot().text).toBeNull();
    controller.update(other);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("notifies subscribers only for visible changes", async () => {
    const pending = Promise.withResolvers<string | null>();
    const controller = createComposerPredictionController(() => pending.promise);
    const changed = vi.fn();
    const dispose = controller.subscribe(changed);
    controller.update(target);
    pending.resolve("Show the diff");
    await pending.promise;
    expect(changed).toHaveBeenCalledTimes(1);
    dispose();
    controller.dismiss(composerPredictionKey(target));
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("retries a failed request on the next activation but caches a successful empty result", async () => {
    const failed = Promise.withResolvers<string | null>();
    const request = vi.fn().mockReturnValueOnce(failed.promise).mockResolvedValue(null);
    const controller = createComposerPredictionController(request);
    controller.update(target);
    failed.reject(new Error("Offline"));
    await expect(failed.promise).rejects.toThrow("Offline");
    controller.update(null);
    controller.update(target);
    expect(request).toHaveBeenCalledTimes(2);
    controller.update(null);
    controller.update(target);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("refreshes the prediction for the current run when preferenceSource changes", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("From text generation model");
    const controller = createComposerPredictionController(request);
    const nativeTarget = {
      ...target,
      suggestionFallback: { legacyModelEnabled: false },
      preferenceSource: "native" as const,
    };
    const modelTarget = {
      ...target,
      suggestionFallback: { legacyModelEnabled: false },
      preferenceSource: "text-generation" as const,
    };

    expect(composerPredictionKey(nativeTarget)).not.toBe(composerPredictionKey(modelTarget));

    controller.update(nativeTarget);
    await Promise.resolve();
    expect(controller.getSnapshot()).toEqual({
      key: composerPredictionKey(nativeTarget),
      text: null,
    });

    controller.update(modelTarget);
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot()).toEqual({
      key: composerPredictionKey(modelTarget),
      text: "From text generation model",
    });
  });
});
