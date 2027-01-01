import {
  DEFAULT_VERIFICATION_BUDGET,
  DEFAULT_VERIFICATION_PROTECTED_PATHS,
  T3VerificationPreset,
  VerificationError,
  type VerificationProjectPreset,
  type VerificationSuggestedDraft,
  type VerificationSuggestSpecInput,
} from "@t3tools/contracts";
import { verificationDraftNeedsTextApi } from "@t3tools/provider-core/server/textGenerationOperations";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { openMediaFile, readMediaFileBytes } from "../assets/MediaFile.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectFile from "../project/T3ProjectFileLoader.ts";
import * as Settings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import { isVerificationError } from "./VerificationCommandApprovals.ts";

const sources = [
  "package.json",
  "Makefile",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "t3.json",
] as const;
const encodeContext = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodePackage = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      packageManager: Schema.optionalKey(Schema.String),
    }),
  ),
);
const targetNames = (names: readonly string[]) =>
  names.filter((name) => /^\w[\w.:-]{0,99}$/.test(name)).slice(0, 100);

// Send target names, not script bodies, dependency URLs, comments or environment values.
function metadata(source: (typeof sources)[number], text: string) {
  switch (source) {
    case "package.json": {
      const pkg = Option.getOrUndefined(decodePackage(text));
      return {
        scripts: targetNames(Object.keys(pkg?.scripts ?? {})),
        packageManager: pkg?.packageManager?.match(/^(npm|pnpm|yarn|bun)@/)?.[1],
      };
    }
    case "Makefile":
      return {
        targets: targetNames(Array.from(text.matchAll(/^(\w[\w.-]*)[ \t]*:/gm), (m) => m[1]!)),
      };
    case "pyproject.toml":
      return {
        tools: targetNames(Array.from(text.matchAll(/^\[tool\.([\w.-]+)\]/gm), (m) => m[1]!)),
      };
    case "t3.json": {
      const file = parseT3ProjectFile(text);
      return {
        scripts: targetNames(file?.scripts?.map((script) => script.name) ?? []),
        presets: file?.verification?.presets?.map((preset) => preset.id) ?? [],
      };
    }
    case "Cargo.toml":
      return { workspace: /^\[workspace\]/m.test(text) };
    case "go.mod":
      return { go: /^go ([\d.]+)/m.exec(text)?.[1] };
  }
}

const readSource = Effect.fn("VerificationDrafts.readSource")(
  function* (filePath: string, source: (typeof sources)[number]) {
    const file = yield* openMediaFile(filePath);
    if (!file) return null;
    const bytes = yield* readMediaFileBytes(
      filePath,
      file,
      0,
      Math.min(32 * 1024, Number(file.info.size)),
    );
    return { source, ...metadata(source, new TextDecoder().decode(bytes)) };
  },
  Effect.scoped,
  Effect.orElseSucceed(() => null),
);

const decodeReply = Schema.decodeUnknownResult(
  Schema.Struct({
    checks: T3VerificationPreset.fields.checks,
    rationale: Schema.String.check(Schema.isMaxLength(2000)),
  }),
  { onExcessProperty: "error" },
);

function draftFromTemplate(
  template: Omit<T3VerificationPreset, "id" | "name" | "description">,
  repoKey: string,
): VerificationSuggestedDraft | string {
  const checks = template.checks.map((check, index) => ({
    ...check,
    id: check.id ?? `check-${index + 1}`,
    repoKey: check.repoKey === undefined ? repoKey : check.repoKey,
    timeoutSeconds: check.timeoutSeconds ?? 180,
  }));
  if (new Set(checks.map((check) => check.id)).size !== checks.length) return "Duplicate check ID.";
  const protectedPaths = template.protectedPaths ?? DEFAULT_VERIFICATION_PROTECTED_PATHS;
  if (protectedPaths.some((pattern) => /[\r\n\0]/.test(pattern)))
    return "Protected paths must be single lines.";
  for (const check of checks) {
    if (check.repoKey !== null && check.repoKey !== repoKey) return "Unknown check repository.";
    const cwd = check.cwd ?? "";
    if (/^(?:\/|(?:\.\/+)*[a-z]:)|[\\\r\n\0]/i.test(cwd) || cwd.split("/").includes(".."))
      return "Check cwd must be a relative directory inside the repository.";
    if (check.command.includes("\0") || /[\r\n\0]/.test(check.name))
      return "Invalid check command or name.";
    const guards = check.outputGuards;
    if (
      guards &&
      [...guards.mustContain, ...guards.mustNotContain].some((line) => /[\r\n\0]/.test(line))
    )
      return "Output guard literals must be single lines.";
  }
  return {
    checks,
    protectedPaths,
    protectBaselineTests: template.protectBaselineTests ?? true,
    requireChanges: template.requireChanges ?? true,
    budget: { ...DEFAULT_VERIFICATION_BUDGET, ...template.budget },
  };
}

export const make = Effect.gen(function* () {
  const files = yield* ProjectFile.T3ProjectFileLoader;
  const items = yield* WorkItems.WorkItemService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* Settings.ServerSettingsService;
  const generation = yield* TextGeneration.TextGeneration;

  const inspectPresets = Effect.fn("VerificationDrafts.inspectPresets")(function* (
    root: string,
    repoKey: string,
  ) {
    const loaded = yield* files.loadVerificationPresets(root);
    if (!loaded.presets) return loaded.presetError ? { presetError: loaded.presetError } : {};
    const presets: VerificationProjectPreset[] = [];
    for (const preset of loaded.presets) {
      const draft = draftFromTemplate(preset, repoKey);
      if (typeof draft === "string")
        return {
          presetError: `Invalid t3.json verification preset "${preset.id}": ${draft}`.slice(0, 500),
        };
      presets.push({ ...preset, ...draft });
    }
    return { presets };
  });

  const suggestSpec = Effect.fn("VerificationService.suggestSpec")(
    function* ({ workItemId, projectId }: VerificationSuggestSpecInput) {
      const item = yield* items.get(workItemId).pipe(
        Effect.mapError(
          (cause) =>
            new VerificationError({
              code: cause.code,
              message: "Could not read the work item.",
              cause: Redacted.make(cause),
            }),
        ),
      );
      if (item.projectId !== projectId || item.archived) {
        return yield* new VerificationError({
          code: "invalid_request",
          message: "Choose an unarchived work item in this project.",
        });
      }
      const project = Option.getOrNull(yield* projects.get(projectId));
      if (!project || project.deletedAt !== null)
        return yield* new VerificationError({ code: "not_found", message: "Project not found." });
      const root = yield* fs.realPath(project.workspaceRoot);
      const detected = (yield* Effect.forEach(sources, (source) =>
        readSource(path.join(root, source), source),
      )).filter((entry) => entry !== null);
      const { title, description, constraints, acceptanceCriteria } = item;
      const resolved = resolveProjectSettings(yield* settings.getSettings, projectId).settings;
      const context = yield* encodeContext({
        title,
        description,
        constraints,
        acceptanceCriteria,
        detected,
      });
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verification-draft-" });
      const generated = yield* generation
        .generateVerificationDraft({
          projectId,
          cwd,
          modelSelection: resolved.textGenerationModelSelection,
          context,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new VerificationError({
                code: "execution",
                message:
                  cause.detail === verificationDraftNeedsTextApi
                    ? verificationDraftNeedsTextApi
                    : "Could not generate checks. Check the text generation model and its structured output.",
                cause: Redacted.make(cause),
              }),
          ),
        );
      const reply = decodeReply(generated);
      if (Result.isFailure(reply))
        return yield* new VerificationError({
          code: "execution",
          message: "Invalid AI verification draft.",
          cause: Redacted.make(reply.failure),
        });
      const draft = draftFromTemplate({ checks: reply.success.checks }, ".");
      if (typeof draft === "string")
        return yield* new VerificationError({ code: "execution", message: draft });
      return {
        draft,
        rationale: reply.success.rationale,
        detectedSources: detected.map(({ source }) => source),
      };
    },
    Effect.scoped,
    Effect.mapError((cause) =>
      isVerificationError(cause)
        ? cause
        : new VerificationError({
            code: "execution",
            message: "Could not prepare an isolated verification draft.",
            cause: Redacted.make(cause),
          }),
    ),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new VerificationError({
            code: "execution",
            message: "The verification draft timed out after 30 seconds.",
          }),
        ),
    }),
  );
  return { inspectPresets, suggestSpec };
});
