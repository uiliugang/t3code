import { loadCaller } from "../../threadAccess.ts";
import * as BrowserTests from "../../../preview/BrowserTests.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationActInputs,
  PreviewAutomationActStepInput as PreviewAutomationActStepInputSchema,
  PreviewAutomationWaitForInput,
  OrchestratorMcpFailure,
  type ToolActivityIcon,
  type ThreadId,
  type PreviewAutomationActBatchResult,
  type PreviewAutomationActStepInput,
  type PreviewAutomationOperation,
  type PreviewAutomationHandoffResult,
  type PreviewAutomationOpenInput,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationResizeResult,
  type PreviewAutomationRunResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationStatus,
  type PreviewTabId,
} from "@t3tools/contracts";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import { browserTargetUrl } from "@t3tools/shared/preview";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit, PreviewToolkit } from "./tools.ts";

/** Whether a preview the agent
 * said nothing about surfaces is the user's `browserAutoShowFloatingPreview`
 * preference, which is desktop-local and unreadable from here — filling in
 * `true` would silently override it for every `preview_open`.
 */
function normalizePreviewOpenInput(input: PreviewAutomationOpenInput): PreviewAutomationOpenInput {
  const open = input.open ?? input.show;
  return {
    ...input,
    ...(open === undefined ? {} : { open, show: open }),
    reuseExistingTab: input.reuseExistingTab ?? true,
  };
}

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  import("@t3tools/contracts").PreviewAutomationError,
  McpInvocationContext.McpInvocationContext | PreviewAutomationBroker.PreviewAutomationBroker
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  let targetTabId = tabId;
  let hasResponsePageUrl = false;
  let responsePageUrl: string | undefined;
  const result = yield* broker.invoke<A>({
    onTargetTab: (resolvedTabId) => {
      targetTabId = resolvedTabId;
    },
    onResponseMeta: (meta) => {
      if (meta.pageUrl !== undefined) {
        hasResponsePageUrl = true;
        responsePageUrl = meta.pageUrl;
      }
    },
    scope,
    operation,
    input,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
  if (["status", "open", "navigate", "snapshot"].includes(operation)) return { result };
  if (hasResponsePageUrl) {
    return {
      result,
      ...(responsePageUrl && /^https?:\/\//i.test(responsePageUrl) && responsePageUrl.length <= 4096
        ? { toolIcon: { _tag: "website" as const, pageUrl: responsePageUrl } }
        : {}),
    };
  }
  const statusTabId =
    (operation !== "evaluate" && typeof result === "object" && result !== null
      ? (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;
  const page = yield* broker
    .invoke<Pick<PreviewAutomationStatus, "url">>({
      scope,
      operation: "status",
      input: { urlOnly: true },
      timeoutMs: 500,
      updateCurrentTab: false,
      ...(statusTabId === undefined ? {} : { tabId: statusTabId }),
    })
    .pipe(Effect.orElseSucceed(() => null));
  return {
    result,
    ...(page?.url && /^https?:\/\//i.test(page.url) && page.url.length <= 4096
      ? { toolIcon: { _tag: "website" as const, pageUrl: page.url } }
      : {}),
  };
});

const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId).pipe(
    Effect.map(({ result, toolIcon }) => ({
      ...result,
      ...(toolIcon ? { toolIcon } : {}),
    })),
  );
};

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);
const decodeActStepEnvelope = Schema.decodeUnknownEffect(PreviewAutomationActStepInputSchema);
const decodeWaitForInput = Schema.decodeUnknownEffect(PreviewAutomationWaitForInput);

const decodeSingleStep = (
  rawStep: unknown,
): Effect.Effect<PreviewAutomationActStepInput, OrchestratorMcpFailure> =>
  decodeActStepEnvelope(rawStep).pipe(
    Effect.mapError(
      (cause) => new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
    ),
    Effect.flatMap((step) => {
      const { action, ...rest } = step;
      if (action === "waitFor") {
        return decodeWaitForInput(rest).pipe(
          Effect.map(
            (decoded): PreviewAutomationActStepInput =>
              ({ action: "waitFor" as const, ...decoded }) as PreviewAutomationActStepInput,
          ),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
          ),
        );
      }
      if (
        rest.modifiers !== undefined &&
        !("modifiers" in PreviewAutomationActInputs[action].fields)
      ) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${action} does not take modifiers; only press does.`,
          }),
        );
      }
      return decodeActInput[action](rest).pipe(
        Effect.map(
          (decoded): PreviewAutomationActStepInput =>
            ({ action, ...decoded }) as PreviewAutomationActStepInput,
        ),
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
        ),
      );
    }),
  );

const UploadedRecordingArtifact = Schema.Struct({
  ...PreviewAutomationRecordingArtifact.fields,
  uploadedAttachmentId: Schema.optional(Schema.String),
});
const decodeUploadedRecordingArtifact = Schema.decodeUnknownEffect(UploadedRecordingArtifact);

export const claimPreviewRecording = Effect.fn("PreviewToolkit.claimRecording")(function* (
  threadId: ThreadId,
  response: unknown,
) {
  const artifact = yield* decodeUploadedRecordingArtifact(response).pipe(
    Effect.mapError(
      (cause) =>
        new PreviewAutomationRecordingTransferError({
          threadId,
          cause,
        }),
    ),
  );
  if (!artifact.uploadedAttachmentId) {
    return yield* new PreviewAutomationRecordingDesktopUpdateRequiredError({ threadId });
  }
  const config = yield* ServerConfig.ServerConfig;
  const uuid = parseAttachmentUuid(artifact.uploadedAttachmentId);
  const extension = parseAttachmentFileExtension(artifact.uploadedAttachmentId);
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuid}-${extension}`;
  if (!uuid || !extension || !threadSegment || artifact.uploadedAttachmentId !== pendingId) {
    return yield* new PreviewAutomationRecordingTransferError({
      threadId,
    });
  }
  const finalId = `${threadSegment}-${uuid}-${extension}`;
  const currentPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${pendingId}.${extension}`,
  });
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${finalId}.${extension}`,
  });
  if (!currentPath || !finalPath) {
    return yield* new PreviewAutomationRecordingTransferError({ threadId });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const validateFile = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.filterOrFail(
        (stat) =>
          stat.type === "File" &&
          Number(stat.size) === artifact.sizeBytes &&
          artifact.sizeBytes > 0 &&
          artifact.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        () => new PreviewAutomationRecordingTransferError({ threadId }),
      ),
    );
  yield* Effect.gen(function* () {
    yield* validateFile(currentPath);
    yield* fileSystem.rename(currentPath, finalPath);
  }).pipe(
    Effect.catchIf(
      (cause) =>
        cause._tag !== "PreviewAutomationRecordingTransferError" &&
        cause.reason._tag === "NotFound",
      () => validateFile(finalPath),
    ),
    Effect.mapError((cause) => new PreviewAutomationRecordingTransferError({ threadId, cause })),
  );
  const { uploadedAttachmentId: _uploadedAttachmentId, ...recording } = artifact;
  return { ...recording, id: finalId, path: finalPath };
});

const handlers = {
  preview_test: McpToolAccess.actsAsCaller(({ id, version, requestId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const { caller } = yield* loadCaller();
      if (!caller || caller.deletedAt || !requestId.trim())
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "A project thread and request ID are required.",
        });
      const tests = yield* BrowserTests.BrowserTests;
      const { runId, status, reason, completed, build } = yield* tests
        .agent(caller.projectId, id, version, scope.thread.threadId, requestId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "capability_denied", message: error.message }),
          ),
        );
      return { runId, status, reason, completed, build };
    }),
  ),
  preview_dialog: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("dialog", input),
  ),
  preview_status: McpToolAccess.readsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("status", input ?? {}),
  ),
  // Models often pass a dev server as both `url` and `target`; the target knows the environment.
  preview_open: McpToolAccess.actsAsCaller(({ target, url, ...input }) =>
    invokeTargeted<PreviewAutomationStatus>(
      "open",
      // Older hosts only read url. Resolve the same target for them without a second navigation.
      normalizePreviewOpenInput({
        ...input,
        ...(target ? { target, url: browserTargetUrl(target) } : url === undefined ? {} : { url }),
      }),
    ),
  ),
  preview_navigate: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("navigate", input, input.timeoutMs),
  ),
  preview_resize: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationResizeResult>("resize", input, input.timeoutMs),
  ),
  preview_set_appearance: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationSetColorSchemeResult>("setColorScheme", input),
  ),
  preview_snapshot: McpToolAccess.readsAsCaller((input) => {
    const { includeImage, save, ...operationInput } = input ?? {};
    // The saved file is for people, so it keeps the resolution the agent's image is capped below.
    return invokeTargeted<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata>(
      "snapshot",
      {
        ...operationInput,
        ...(save === true ? (includeImage ? { fullScreenshot: true } : { fullOnly: true }) : {}),
        ...(includeImage ? { inlineFormat: "jpeg" as const } : {}),
        ...(includeImage === true || save === true ? {} : { pixelsRequired: false }),
      },
    );
  }),
  preview_act: McpToolAccess.actsAsCaller(({ action, steps, after, settleMs, tabId, ...input }) => {
    const useBatch =
      steps !== undefined ||
      (after !== undefined && after !== "none") ||
      (settleMs !== undefined && settleMs > 0);
    if (!useBatch && action !== undefined) {
      // Single atomic action with no inline receipt: keep the original direct path.
      return (
        input.modifiers !== undefined && !("modifiers" in PreviewAutomationActInputs[action].fields)
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `${action} does not take modifiers; only press does.`,
              }),
            )
          : decodeActInput[action]({ ...input, ...(tabId === undefined ? {} : { tabId }) }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
              ),
            )
      ).pipe(
        Effect.flatMap((decoded) =>
          invokeTargeted<object>(
            action,
            decoded,
            "timeoutMs" in decoded ? decoded.timeoutMs : undefined,
          ),
        ),
      );
    }
    const rawSteps: ReadonlyArray<unknown> =
      steps ?? (action !== undefined ? [{ action, ...input }] : []);
    return Effect.forEach(rawSteps, decodeSingleStep).pipe(
      Effect.flatMap((decodedSteps) =>
        invokeTargeted<PreviewAutomationActBatchResult>(
          "actBatch",
          {
            ...(tabId === undefined ? {} : { tabId }),
            steps: decodedSteps,
            ...(after === undefined ? {} : { after }),
            ...(settleMs === undefined ? {} : { settleMs }),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          },
          input.timeoutMs,
        ),
      ),
    );
  }),
  preview_evaluate: McpToolAccess.actsAsCaller(({ tabId, ...input }) =>
    invoke<unknown>("evaluate", input, undefined, tabId).pipe(
      Effect.map(({ result, toolIcon }) => ({
        value: result ?? null,
        ...(toolIcon ? { toolIcon } : {}),
      })),
    ),
  ),
  preview_wait_for: McpToolAccess.readsAsCaller((input) =>
    invokeTargeted<object>("waitFor", input, input.timeoutMs),
  ),
  // The broker's wait must outlast the script's own deadline by the host response grace.
  preview_run: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationRunResult>("run", input, (input.timeoutMs ?? 30_000) + 5_000),
  ),
  preview_handoff: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationHandoffResult>(
      "handoff",
      input,
      (input.timeoutMs ?? 60_000) + 5_000,
    ),
  ),
  preview_recording_start: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationRecordingStatus>("recordingStart", input ?? {}).pipe(
      Effect.map((status) => ({ ...status, maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES })),
    ),
  ),
  preview_recording_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const { tabId, ...operationInput } = input;
      const response = yield* invoke<unknown>(
        "recordingStop",
        { ...operationInput, transferToEnvironment: true },
        PREVIEW_RECORDING_STOP_TIMEOUT_MS,
        tabId,
      );
      const artifact = yield* claimPreviewRecording(scope.thread.threadId, response.result);
      return { ...artifact, ...(response.toolIcon ? { toolIcon: response.toolIcon } : {}) };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PreviewToolkit.tools>;

const { preview_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(PreviewStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot,
});
