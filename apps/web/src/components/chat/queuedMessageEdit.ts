import { resolveQueuedEditExit } from "@t3tools/client-runtime/queued-run-edit";
import type {
  ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
  ComposerContextId,
  ComposerContextRecord,
  EnvironmentContextRecord,
  EnvironmentId,
  ModelSelection,
  OrchestrationMessageContext,
  PreviewAnnotationContextRecord,
  PreviewAnnotationPayload,
  ResponseContextRecord,
  ThreadContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import {
  replaceComposerContextReferences,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import * as Equal from "effect/Equal";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  terminalContextDedupKey,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { collectComposerPromptInlineTokens } from "../../composer-editor-mentions";
import { getMessages, msg } from "gt-react";

import { movePendingKeys } from "./pendingKeys";
import { pendingDraftWork } from "./pendingDraftWork";
import {
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "./preparingComposerImages";
import { discardComposerDraftContent } from "../../lib/discardComposerDraft";
import {
  asKnownContextRecord,
  attachmentContextRecord,
  buildMessageContext,
  isResponseContextRecord,
  isSameComposerContextPayload,
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentContextReference,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
  producerIdFromComposerContextId,
  removeInlineContextReference,
  type ComposerContextReference,
} from "../../lib/composerContextReferences";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";

export function isQueuedImageAttachment(
  attachment: ChatAttachment,
): attachment is ChatImageAttachment {
  return attachment.type === "image";
}

export function isQueuedFileAttachment(
  attachment: ChatAttachment,
): attachment is ChatFileAttachment {
  return attachment.type === "file";
}

export function attachmentContextIdsForRecord(
  context: OrchestrationMessageContext | undefined,
  attachment: Pick<ChatAttachment, "id" | "type">,
): ComposerContextId[] {
  return (context?.records ?? []).flatMap((record) =>
    record.kind === attachment.type &&
    "attachmentId" in record &&
    record.attachmentId === attachment.id
      ? [record.contextId]
      : [],
  );
}

export function matchRestorableQueuedAttachment(input: {
  readonly environmentId: EnvironmentId;
  readonly sourceEnvironmentId: EnvironmentId | null;
  readonly record: Extract<ComposerContextRecord, { kind: "image" | "file" }>;
  readonly removedQueuedAttachments: ReadonlyArray<{
    readonly attachment: ChatAttachment;
    readonly contextIds: ReadonlyArray<ComposerContextId>;
  }>;
}): { readonly attachment: ChatAttachment; readonly contextId: ComposerContextId } | null {
  if (input.sourceEnvironmentId !== input.environmentId) return null;
  const match = input.removedQueuedAttachments.find(
    ({ attachment, contextIds }) =>
      (isQueuedImageAttachment(attachment) || isQueuedFileAttachment(attachment)) &&
      attachment.type === input.record.kind &&
      contextIds.some((contextId) =>
        isSameComposerContextPayload(
          attachmentContextRecord({
            attachment,
            attachmentId: attachment.id,
            contextId,
          }),
          input.record,
        ),
      ),
  );
  if (!match || match.contextIds.length === 0) return null;
  const contextId =
    match.contextIds.find((candidate) => candidate === input.record.contextId) ??
    match.contextIds[0]!;
  return { attachment: match.attachment, contextId };
}

export interface HydratedQueuedEditContext {
  readonly text: string;
  readonly reply: ResponseContextRecord | null;
  readonly threadContexts: ThreadContextRecord[];
  readonly environmentContexts: EnvironmentContextRecord[];
  readonly terminalContexts: TerminalContextDraft[];
  readonly reviewComments: ReviewCommentContext[];
  readonly previewAnnotations: PreviewAnnotationPayload[];
  /** By annotation id. The composer cannot change an annotation, so a save sends these as they were. */
  readonly originalPreviewAnnotations: ReadonlyMap<string, PreviewAnnotationContextRecord>;
  /** Older annotations count elements they hold no details for, which a draft cannot represent. */
  readonly lossyAnnotationIds: ReadonlySet<string>;
}

export function draftContextRecords(
  draft: Pick<
    HydratedQueuedEditContext,
    | "terminalContexts"
    | "reviewComments"
    | "previewAnnotations"
    | "threadContexts"
    | "environmentContexts"
  >,
): ReadonlyArray<ComposerContextRecord> {
  return (
    buildMessageContext({
      terminalContexts: draft.terminalContexts,
      reviewComments: draft.reviewComments,
      previewAnnotations: draft.previewAnnotations,
      threadContexts: draft.threadContexts,
      environmentContexts: draft.environmentContexts,
    })?.records ?? []
  );
}

/** Two context ids can fold to one draft id (e.g. a re-sent terminal or another thread's id). */
function withUniqueId<T extends { readonly id: string }>(
  entry: T,
  taken: ReadonlyArray<T>,
  index: number,
): T {
  const used = new Set(taken.map(({ id }) => id));
  if (!used.has(entry.id)) return entry;
  let suffix = index + 1;
  while (used.has(`${entry.id}-${suffix}`)) suffix += 1;
  return { ...entry, id: `${entry.id}-${suffix}` };
}

function rewriteChips(prompt: string, rewrites: ReadonlyMap<string, string>): string {
  if (rewrites.size === 0) return prompt;
  return replaceComposerContextReferences(
    prompt,
    (occurrence) => rewrites.get(occurrence.contextId) ?? occurrence.source,
  );
}

/**
 * Loads the records a queued message's text still points at into the shapes the composer holds.
 * A record whose draft id changes has its chip rewritten to match, so a save keeps them paired.
 */
export function hydrateQueuedEditContext(input: {
  readonly threadId: ThreadId;
  readonly sentText: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly isLeadingSlashSkill?: ((name: string) => boolean) | undefined;
}): HydratedQueuedEditContext {
  const referenced = new Set(collectInlineContextIds(input.sentText));
  const records = (input.context?.records ?? []).filter((record) =>
    referenced.has(record.contextId),
  );
  // A reply shows above the composer while its message is edited, not as a chip in the text.
  // Only the reply the text still points at: a removed or replaced one stays behind as a record.
  const reply = records.find(isResponseContextRecord) ?? null;
  const threadContexts: ThreadContextRecord[] = [];
  const environmentContexts: EnvironmentContextRecord[] = [];
  const terminalContexts: TerminalContextDraft[] = [];
  const reviewComments: ReviewCommentContext[] = [];
  const previewAnnotations: PreviewAnnotationPayload[] = [];
  const originalPreviewAnnotations = new Map<string, PreviewAnnotationContextRecord>();
  const lossyAnnotationIds = new Set<string>();
  const rewrittenChips = new Map<string, string>();
  const pointChipAt = (record: ComposerContextRecord, reference: ComposerContextReference) => {
    if (reference.contextId !== record.contextId) {
      rewrittenChips.set(record.contextId, formatInlineContextReference(reference));
    }
  };

  for (const [index, candidate] of records.entries()) {
    const record = asKnownContextRecord(candidate);
    switch (record?.kind) {
      case "thread":
        threadContexts.push(record);
        break;
      case "environment":
        environmentContexts.push(record);
        break;
      case "terminal": {
        const imported = terminalContextDraftFromRecord(record, input.threadId);
        const dedupKey = terminalContextDedupKey(imported);
        let context = terminalContexts.find((entry) => terminalContextDedupKey(entry) === dedupKey);
        if (!context) {
          context = withUniqueId(
            { ...imported, id: toComposerContextId(imported.id) },
            terminalContexts,
            index,
          );
          terminalContexts.push(context);
        }
        pointChipAt(record, terminalContextReference(context));
        break;
      }
      case "review-comment": {
        const comment = withUniqueId(reviewCommentFromRecord(record), reviewComments, index);
        reviewComments.push(comment);
        pointChipAt(record, reviewCommentContextReference(comment));
        break;
      }
      case "preview-annotation": {
        const annotation = withUniqueId(
          previewAnnotationFromRecord(record),
          previewAnnotations,
          index,
        );
        previewAnnotations.push(annotation);
        pointChipAt(record, previewAnnotationContextReference(annotation));
        originalPreviewAnnotations.set(annotation.id, {
          ...record,
          contextId: previewAnnotationContextId(annotation.id),
        });
        if (previewAnnotationContextRecord(annotation).targetSummary !== record.targetSummary) {
          lossyAnnotationIds.add(annotation.id);
        }
        break;
      }
      case "element": {
        const id = producerIdFromComposerContextId("element", record.contextId);
        const annotation = withUniqueId(
          elementContextToPreviewAnnotation(record, id, new Date().toISOString()),
          previewAnnotations,
          index,
        );
        previewAnnotations.push(annotation);
        pointChipAt(record, previewAnnotationContextReference(annotation));
        break;
      }
    }
  }

  const withoutReply = reply
    ? removeInlineContextReference(input.sentText, reply.contextId).prompt
    : input.sentText;
  const { isLeadingSlashSkill } = input;
  const collectTokens = isLeadingSlashSkill
    ? (text: string) =>
        collectComposerPromptInlineTokens(text, {
          isLeadingSlashSkill,
        })
    : collectComposerPromptInlineTokens;
  return {
    text: restoreTrailingTokenSpace(rewriteChips(withoutReply, rewrittenChips), collectTokens),
    reply,
    threadContexts,
    environmentContexts,
    terminalContexts,
    reviewComments,
    previewAnnotations,
    originalPreviewAnnotations,
    lossyAnnotationIds,
  };
}

export function discardQueuedEditDraft(target: ComposerThreadTarget): void {
  discardComposerDraftContent(target);
  useComposerDraftStore.getState().clearDraftThread(target);
}

interface QueuedEditBaseline {
  readonly originalText: string;
  readonly originalModelSelection?: ModelSelection;
  readonly originalReplyTo: ResponseContextRecord | null;
  readonly originalContextRecords?: ReadonlyArray<ComposerContextRecord> | undefined;
  readonly removedExistingAttachment?: boolean;
}

function changedModel(draft: ComposerThreadDraftState | null, input: QueuedEditBaseline) {
  const model = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  return model && !Equal.equals(model, input.originalModelSelection) ? model : undefined;
}

export function queuedEditDraftChanged(
  draft: ComposerThreadDraftState | null,
  input: QueuedEditBaseline,
) {
  return (
    (draft?.prompt ?? "") !== input.originalText ||
    (draft?.images.length ?? 0) > 0 ||
    (draft?.files.length ?? 0) > 0 ||
    input.removedExistingAttachment === true ||
    changedModel(draft, input) !== undefined ||
    !Equal.equals(draft?.replyTo ?? null, input.originalReplyTo) ||
    (input.originalContextRecords !== undefined &&
      !Equal.equals(draft ? draftContextRecords(draft) : [], input.originalContextRecords))
  );
}

export function recoverQueuedMessageEdit(
  input: QueuedEditBaseline & {
    readonly editTarget: ComposerThreadTarget;
    readonly threadTarget: ComposerThreadTarget;
    readonly existingAttachmentContextIds?: ReadonlyArray<string>;
  },
): ReturnType<typeof resolveQueuedEditExit> {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(input.editTarget);
  const strippedPrompt =
    draft && (input.existingAttachmentContextIds?.length ?? 0) > 0
      ? input.existingAttachmentContextIds!.reduce(
          (prompt, contextId) => removeInlineContextReference(prompt, contextId).prompt,
          draft.prompt,
        )
      : draft?.prompt;
  const recoveredDraft =
    draft && strippedPrompt !== undefined && strippedPrompt !== draft.prompt
      ? { ...draft, prompt: strippedPrompt }
      : draft;
  const threadDraft = store.getComposerDraft(input.threadTarget);
  const pending = pendingDraftWork.has(composerTargetKey(input.editTarget));
  const editPreparingImages = countPreparingComposerImages(composerTargetKey(input.editTarget));
  const recovery = resolveQueuedEditExit({
    editChanged: queuedEditDraftChanged(draft, input) || editPreparingImages > 0 || pending,
    restorable:
      composerDraftHasUserContent(recoveredDraft) ||
      !!strippedPrompt ||
      editPreparingImages > 0 ||
      pending,
    threadDraftEmpty:
      !pending &&
      !pendingDraftWork.has(composerTargetKey(input.threadTarget)) &&
      !threadDraft?.prompt &&
      !composerDraftHasUserContent(threadDraft) &&
      countPreparingComposerImages(composerTargetKey(input.threadTarget)) === 0,
  });
  if (recovery === "detached") return recovery;
  // Keys can join an occupied draft without copying the original queued message back into it.
  const movedKeys = movePendingKeys(
    composerTargetKey(input.editTarget),
    composerTargetKey(input.threadTarget),
  );
  if (recovery === "kept") {
    if (draft && strippedPrompt !== undefined && strippedPrompt !== draft.prompt) {
      store.setPrompt(input.editTarget, strippedPrompt);
    }
    store.moveComposerContent(input.editTarget, input.threadTarget);
    movePreparingComposerImagesToThread(composerTargetKey(input.editTarget), input.threadTarget);
    const modelSelection = changedModel(draft, input);
    if (modelSelection)
      store.setModelSelection(input.threadTarget, modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    store.clearComposerContent(input.editTarget);
    store.clearDraftThread(input.editTarget);
  } else {
    discardQueuedEditDraft(input.editTarget);
  }
  return movedKeys && recovery === "clean" ? "kept" : recovery;
}

export async function prepareQueuedEditAttachments(input: {
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly uploadFiles: (
    files: ReadonlyArray<ComposerFileAttachment>,
  ) => Promise<ReadonlyArray<ChatAttachment>>;
  readonly readImage: (file: File) => Promise<string>;
}) {
  const files = input.files.length === 0 ? [] : await input.uploadFiles(input.files);
  if (files.length !== input.files.length)
    throw new Error((await getMessages())(msg("Retry or remove failed uploads before saving.")));
  const images = await Promise.all(
    input.images.map(async (image) => ({
      type: "image" as const,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: await input.readImage(image.file),
      ...(image.source ? { source: image.source } : {}),
    })),
  );
  return [...input.existingAttachments, ...images, ...files];
}
