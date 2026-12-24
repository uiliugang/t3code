import {
  type EnvironmentId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2WorkflowOrigin,
  type ScopedThreadRef,
} from "@t3tools/contracts";

/** Where a thread came from, for the one link that leads back there. */
export type ThreadOrigin =
  | {
      readonly kind: "side-chat" | "subagent" | "fork" | "launched";
      readonly ref: ScopedThreadRef;
      /** Its title when this thread started, for a client that cannot read it. */
      readonly title: string | null;
    }
  | { readonly kind: "workflow"; readonly run: OrchestrationV2WorkflowOrigin };

/** The thread `reference` names, which is in `environmentId` unless it names another. */
export function threadReferenceRef(
  reference: OrchestrationV2ThreadReference,
  environmentId: EnvironmentId,
): ScopedThreadRef {
  return {
    environmentId: reference.environmentId ?? environmentId,
    threadId: reference.threadId,
  };
}

/** The thread whose agent sent `message`, here or in a linked environment. */
export function messageSenderReference(
  message: Pick<OrchestrationV2ConversationMessage, "senderThreadId" | "linkedSender">,
): OrchestrationV2ThreadReference | null {
  return (
    message.linkedSender ??
    (message.senderThreadId === undefined ? null : { threadId: message.senderThreadId })
  );
}

/** Whether a notice's summary names something at this spot: in quotes, or as one of a list. */
const isListedName = (text: string, start: number, end: number) =>
  /(?:[:,] |[("])$/u.test(text.slice(0, start)) && /^(?:[,)"]|$)/u.test(text.slice(end));

/**
 * Cuts `text` around each thread it names, so the names can link, wherever they come in it. The
 * threads it does not name are left over.
 */
export function splitThreadNames(
  text: string,
  threads: ReadonlyArray<OrchestrationV2ThreadReference>,
): {
  readonly parts: ReadonlyArray<string | OrchestrationV2ThreadReference>;
  readonly unnamed: ReadonlyArray<OrchestrationV2ThreadReference>;
} {
  const names: Array<{ start: number; end: number; thread: OrchestrationV2ThreadReference }> = [];
  // Longest first, so a title that is part of a longer one cannot claim its place there.
  const byLength = [...threads].sort(
    (left, right) => (right.title?.length ?? 0) - (left.title?.length ?? 0),
  );
  for (const thread of byLength) {
    const title = thread.title ?? "";
    let start = title === "" ? -1 : text.indexOf(title);
    while (
      start !== -1 &&
      (!isListedName(text, start, start + title.length) ||
        names.some((name) => start < name.end && name.start < start + title.length))
    )
      start = text.indexOf(title, start + 1);
    if (start !== -1) names.push({ start, end: start + title.length, thread });
  }
  const parts: Array<string | OrchestrationV2ThreadReference> = [];
  let cursor = 0;
  for (const { start, end, thread } of names.sort((left, right) => left.start - right.start)) {
    parts.push(text.slice(cursor, start), thread);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return {
    parts,
    unnamed: threads.filter((thread) => !names.some((name) => name.thread === thread)),
  };
}
