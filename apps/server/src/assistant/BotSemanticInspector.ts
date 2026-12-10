import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import type { ThreadId } from "@t3tools/contracts";
import { textGeneratorForSelection } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";

const INSPECTION_TIMEOUT = "15 seconds";
const RECENT_CONTEXT_MAX_CHARS = 1_500;

export const BotSemanticInspectionStatus = Schema.Literals([
  "healthy",
  "stagnant",
  "unavailable",
  "error",
]);
export type BotSemanticInspectionStatus = typeof BotSemanticInspectionStatus.Type;

export const BotSemanticInspectionConfidence = Schema.Literals(["low", "medium", "high"]);
export type BotSemanticInspectionConfidence = typeof BotSemanticInspectionConfidence.Type;

export const BotSemanticInspectionSuggestedAction = Schema.Literals([
  "continue",
  "nudge_lane",
  "escalate_router",
]);
export type BotSemanticInspectionSuggestedAction = typeof BotSemanticInspectionSuggestedAction.Type;

const InspectionReply = Schema.Struct({
  status: BotSemanticInspectionStatus,
  confidence: BotSemanticInspectionConfidence,
  summary: Schema.NullOr(Schema.String),
  suggestedAction: BotSemanticInspectionSuggestedAction,
});

export interface BotSemanticInspectionResult {
  readonly status: BotSemanticInspectionStatus;
  readonly confidence: BotSemanticInspectionConfidence;
  readonly summary: string | null;
  readonly suggestedAction: BotSemanticInspectionSuggestedAction;
}

export interface BotSemanticInspectionInput {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly recentContext: string;
}

export class BotSemanticInspector extends Context.Service<
  BotSemanticInspector,
  {
    readonly inspectStagnation: (
      input: BotSemanticInspectionInput,
    ) => Effect.Effect<BotSemanticInspectionResult>;
  }
>()("t3/assistant/BotSemanticInspector") {}

function unavailable(): BotSemanticInspectionResult {
  return {
    status: "unavailable",
    confidence: "low",
    summary: "No enabled text generator configured for Tier-2 semantic inspection.",
    suggestedAction: "continue",
  };
}

function failed(): BotSemanticInspectionResult {
  return {
    status: "error",
    confidence: "low",
    summary: null,
    suggestedAction: "continue",
  };
}

function buildPrompt(input: BotSemanticInspectionInput): string {
  const recent = Array.from(input.recentContext).slice(0, RECENT_CONTEXT_MAX_CHARS).join("");
  return [
    "You are a read-only stagnation inspector for one coding agent thread.",
    "Decide whether the thread is making meaningful progress or is stuck in a loop.",
    "",
    `Thread title: ${input.title}`,
    "",
    "Recent context:",
    recent.length === 0 ? "(no recent context)" : recent,
    "",
    "Return only JSON with these exact fields:",
    '{"status":"healthy"|"stagnant","confidence":"low"|"medium"|"high","summary":string|null,"suggestedAction":"continue"|"nudge_lane"|"escalate_router"}',
    "",
    "Rules:",
    "- healthy means the agent is still producing new work or new output.",
    "- stagnant means it repeats the same action, waits without progress, or loops.",
    "- confidence low means you cannot tell from the context.",
    "- continue for healthy; nudge_lane to prompt the thread's supervision lane; escalate_router only when a human decision is needed.",
  ].join("\n");
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const textGenerators = yield* Effect.serviceOption(TextGenerators.TextGenerators);

  const inspectStagnation: BotSemanticInspector["Service"]["inspectStagnation"] = Effect.fn(
    "BotSemanticInspector.inspectStagnation",
  )(function* (input) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (settings === null) return unavailable();
    const selection = settings.textGenerationModelSelection;
    const generator = textGeneratorForSelection(settings, selection.instanceId);
    if (generator === undefined || !generator.enabled) return unavailable();
    if (Option.isNone(textGenerators)) return unavailable();

    const runner = yield* textGenerators.value.runner(selection.instanceId);
    if (runner === undefined) return unavailable();

    const request: TextGenerationOperations.Request<typeof InspectionReply> = {
      operation: "generateReviewGuide",
      cwd: config.baseDir,
      prompt: buildPrompt(input),
      outputSchema: InspectionReply,
      modelSelection: selection,
      responseTimeout: INSPECTION_TIMEOUT,
    };
    return yield* runner(request).pipe(
      Effect.map((reply): BotSemanticInspectionResult => ({
        status: reply.status,
        confidence: reply.confidence,
        summary: reply.summary === null ? null : Array.from(reply.summary).slice(0, 280).join(""),
        suggestedAction: reply.suggestedAction,
      })),
      Effect.timeoutOption(INSPECTION_TIMEOUT),
      Effect.map(Option.getOrElse(failed)),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        return Effect.logWarning("Bot semantic inspection failed", {
          threadId: input.threadId,
          cause,
        }).pipe(Effect.as(failed()));
      }),
    );
  });

  return BotSemanticInspector.of({ inspectStagnation });
});

export const layer = Layer.effect(BotSemanticInspector, make);
