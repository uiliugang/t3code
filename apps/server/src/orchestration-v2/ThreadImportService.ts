import {
  type ChatAttachment,
  ChatAttachmentId,
  CommandId,
  EventId,
  threadMoveMessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
  type ProviderInteractionMode,
  ProjectId,
  type RunId,
  type RuntimeMode,
  type ThreadWorkspaceRevision,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { deletePendingAttachment } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as AttachmentClaims from "./AttachmentClaims.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const IMPORT_EVENT_PREFIX = "thread-import:v1";

/** The imported thread's events could not be written. */
export class ThreadImportWriteError extends Schema.TaggedError<ThreadImportWriteError>()(
  "ThreadImportWriteError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread could not be imported.";
  }
}

/** A retried import named another project than the one the thread landed in. */
export class ThreadImportProjectMismatchError extends Schema.TaggedError<ThreadImportProjectMismatchError>()(
  "ThreadImportProjectMismatchError",
  { threadId: ThreadId, existingProjectId: ProjectId },
) {
  override get message(): string {
    return `This handoff was already imported into another project (${this.existingProjectId}).`;
  }
}

/** A retried import came over another link than the one that moved the thread here. */
export class ThreadImportOtherLinkError extends Schema.TaggedError<ThreadImportOtherLinkError>()(
  "ThreadImportOtherLinkError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This handoff was already imported over another link.";
  }
}

/** An imported attachment could not be claimed for the new thread. */
export class ThreadImportAttachmentError extends Schema.TaggedError<ThreadImportAttachmentError>()(
  "ThreadImportAttachmentError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread's attachments could not be imported.";
  }
}

export type ThreadImportError =
  | ThreadImportWriteError
  | ThreadImportOtherLinkError
  | ThreadImportProjectMismatchError
  | ThreadImportAttachmentError;

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly workspace?: ThreadWorkspaceRevision;
  readonly branch: string | null;
  readonly undo: Effect.Effect<void>;
}

/**
 * Creates a thread here from another environment's conversation. Its history is run-less and
 * marked imported, so the first run gets it as context whatever the provider. Ids derive from
 * the source thread and the handoff, so a retried import returns the first one's thread.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly importThread: <E = never>(
      input: OrchestratorMcpThreadImportInput & {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
        /** Prepares the thread's checkout, only when this import creates the thread. */
        readonly workspace?: Effect.Effect<ImportedWorkspace, E>;
      },
    ) => Effect.Effect<OrchestratorMcpThreadImportResult, ThreadImportError | E>;
  }
>()("t3/orchestration-v2/ThreadImportService") {}

const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const crypto = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const documents = yield* DocumentText.DocumentText;
  const imports = yield* KeyedLock.make<ThreadId>();

  /** The thread an import of `source` creates here, the same on every retry. */
  const importedThreadId = (source: OrchestratorMcpThreadImportInput["source"]) =>
    crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `${source.environmentId}\n${source.threadId}\n${source.handoffId}`,
        ),
      )
      .pipe(
        Effect.map((digest) => ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`)),
        Effect.orDie,
      );

  const asChatAttachment = (
    attachment: NonNullable<
      OrchestratorMcpThreadImportInput["messages"][number]["attachments"]
    >[number],
  ): ChatAttachment => ({
    type: attachment.type,
    id: ChatAttachmentId.make(attachment.attachmentId),
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  });

  /**
   * Copies the move's pending uploads into the imported thread per message so multi-turn
   * histories do not trip single-turn attachment limits. Failed writes release every copy.
   */
  const claimImportedAttachments = Effect.fn("ThreadImportService.claimImportedAttachments")(
    function* (threadId: ThreadId, messages: OrchestratorMcpThreadImportInput["messages"]) {
      const claimedPaths: string[] = [];
      const requested: Array<{ readonly attachmentId: string }> = [];
      const history: Array<ImportedHistory.ImportedHistoryMessage> = [];
      return yield* Effect.gen(function* () {
        for (const message of messages) {
          const messageAttachments = message.attachments ?? [];
          if (messageAttachments.length === 0) {
            history.push({
              role: message.role,
              text: message.text,
              createdAt: message.createdAt,
            });
            continue;
          }
          const claimed = yield* AttachmentClaims.claimPendingAttachments({
            threadId,
            attachments: messageAttachments.map(asChatAttachment),
          }).pipe(
            Effect.provideService(ServerConfig.ServerConfig, config),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(DocumentText.DocumentText, documents),
            Effect.mapError((cause) => new ThreadImportAttachmentError({ threadId, cause })),
          );
          claimedPaths.push(...claimed.claimedPaths);
          requested.push(...messageAttachments);
          history.push({
            role: message.role,
            text: message.text,
            createdAt: message.createdAt,
            attachments: claimed.attachments,
          });
        }
        return { history, claimedPaths, requested };
      }).pipe(
        Effect.onError(() =>
          claimedPaths.length === 0
            ? Effect.void
            : AttachmentClaims.releaseClaimedAttachments(claimedPaths).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              ),
        ),
      );
    },
  );

  /** The move's pending uploads are spent once the thread owns its copies. */
  const spendPendingUploads = (attachments: ReadonlyArray<{ readonly attachmentId: string }>) =>
    Effect.forEach(
      [...new Set(attachments.map((attachment) => attachment.attachmentId))],
      (attachmentId) =>
        deletePendingAttachment(attachmentId).pipe(
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.ignore,
        ),
      { discard: true },
    );

  const historyEvents = (
    threadId: ThreadId,
    messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>,
  ): ReadonlyArray<OrchestrationV2DomainEvent> =>
    messages.flatMap((message, index) =>
      ImportedHistory.importedMessageEvents({
        prefix: IMPORT_EVENT_PREFIX,
        threadId,
        index,
        message,
      }),
    );

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(input.source);
    const created = yield* imports.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        let landed = existing;
        if (existing === null) {
          const workspace = input.workspace === undefined ? undefined : yield* input.workspace;
          const now = yield* DateTime.now;
          const thread: OrchestrationV2AppThread = {
            createdBy: "agent",
            creationSource: "mcp",
            id: threadId,
            projectId: input.projectId,
            title: input.title,
            ...(input.group ? { group: input.group } : {}),
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: workspace === undefined ? (input.branch ?? null) : workspace.branch,
            worktreePath:
              workspace === undefined ? (input.worktreePath ?? null) : workspace.worktreePath,
            ...(workspace?.workspace === undefined ? {} : { workspace: workspace.workspace }),
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: null,
            historyOrigin: "v1_import",
            ...(workspace && input.subagentBranches?.length
              ? { movedSubagentBranches: input.subagentBranches.map(({ branch }) => branch) }
              : {}),
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          let claimedPaths: ReadonlyArray<string> = [];
          const releaseClaimed = () =>
            claimedPaths.length === 0
              ? Effect.void
              : AttachmentClaims.releaseClaimedAttachments(claimedPaths).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                );
          const create = Effect.gen(function* () {
            const prepared = yield* claimImportedAttachments(threadId, input.messages);
            claimedPaths = prepared.claimedPaths;
            return yield* sink
              .write({
                events: [
                  {
                    id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
                    type: "thread.created",
                    threadId,
                    providerInstanceId: input.modelSelection.instanceId,
                    occurredAt: now,
                    payload: thread,
                  },
                  ...historyEvents(threadId, prepared.history),
                ],
              })
              .pipe(
                Effect.as(null),
                // A concurrent retry may have written the same events first.
                Effect.catchCause((cause) =>
                  threads.getThreadShell(threadId).pipe(
                    Effect.orElseSucceed(() => null),
                    Effect.filterOrElse(
                      (raced): raced is NonNullable<typeof raced> => raced !== null,
                      () => Effect.failCause(cause),
                    ),
                  ),
                ),
                // Copies made for a thread that now does not exist; the source may send them again.
                Effect.tapError(releaseClaimed),
                // The uploads are spent once the thread owns its copies.
                Effect.tap(() => spendPendingUploads(prepared.requested)),
                Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
              );
          });
          landed = yield* create.pipe(
            // The checkout was made for a thread that now does not exist.
            Effect.tapError(() => workspace?.undo ?? Effect.void),
            // An interrupt can land after the write committed; the thread then owns its files.
            Effect.onInterrupt(() =>
              threads.getThreadShell(threadId).pipe(
                Effect.flatMap((written) =>
                  written === null
                    ? Effect.all([workspace?.undo ?? Effect.void, releaseClaimed()], {
                        discard: true,
                      })
                    : Effect.void,
                ),
                // A lookup that fails says nothing about the write: keep the checkout.
                Effect.ignore,
              ),
            ),
          );
        }
        // A retry, or the loser of a race, continues the thread only as the import that made it.
        if (landed !== null) {
          if (landed.projectId !== input.projectId) {
            return yield* new ThreadImportProjectMismatchError({
              threadId,
              existingProjectId: landed.projectId,
            });
          }
          if (landed.linkOrigin?.sessionId !== input.linkOrigin?.sessionId) {
            return yield* new ThreadImportOtherLinkError({ threadId });
          }
        }
        return landed === null;
      }),
    );
    const runId = yield* startContinuation(threadId, input);
    return { threadId, projectId: input.projectId, created, runId };
  });

  /** Sends the continuation prompt once; a retry replays the same command. */
  const startContinuation = (
    threadId: ThreadId,
    input: Parameters<ThreadImportService["Service"]["importThread"]>[0],
  ): Effect.Effect<RunId | null> =>
    input.continuationPrompt === undefined
      ? Effect.succeed(null)
      : threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
            threadId,
            messageId: threadMoveMessageId(threadId),
            // Names where the thread came from; clients draw this message as the move's divider.
            linkedSender: {
              environmentId: input.source.environmentId,
              threadId: input.source.threadId,
              title: input.title,
            },
            text: input.continuationPrompt,
            attachments: [],
            modelSelection: input.modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            // The user there may have raised the thread's modes since it was imported.
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
            }),
            Effect.flatMap(() => threads.getThreadRecords(threadId, ["runs"])),
            Effect.map(
              (records) =>
                records.runs.find((run) => run.userMessageId === threadMoveMessageId(threadId))
                  ?.id ?? null,
            ),
            // The thread already exists. Confirm the import even if its first run could not start.
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.continuation-failed", { threadId, cause }).pipe(
                Effect.as(null),
              ),
            ),
          );

  return ThreadImportService.of({ importThread });
});

export const layer = Layer.effect(ThreadImportService, make);
