import {
  type ChatAttachment,
  type ChatFileAttachment,
  type ComposerContextRecord,
  type GuestMessageAttribution,
  type OrchestrationMessageContext,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2IdleCompaction,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserMessageInputIntent,
  type ReviewCommentContextRecord,
  ScheduledTaskId,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { imageMimeType } from "@t3tools/shared/image";
import { isFileQuoteReviewComment } from "@t3tools/shared/reviewCommentFormat";
import { videoMimeType } from "@t3tools/shared/video";
import { msg } from "gt-i18n";

/** The working row while T3 Code's own compaction runs. */
export const IDLE_COMPACTING_LABELS = {
  beforeCacheExpires: msg("Compacting before the cache expires…"),
  onReturn: msg("Compacting…"),
} satisfies Record<OrchestrationV2IdleCompaction, string>;

/** Leads the finished compaction's token counts, in place of "Context compacted". */
export const IDLE_COMPACTION_TITLES = {
  beforeCacheExpires: msg("Auto-compacted before cache expiry"),
  onReturn: msg("Context compacted before sending"),
} satisfies Record<OrchestrationV2IdleCompaction, string>;

const LEGACY_AUTOMATION_PREFIX = /^\[Triggered by schedule task: [^\r\n]+\]\r?\n\r?\n/;
const LEGACY_AUTOMATION_MESSAGE_ID = /^scheduled-task-message:(.+):\d+:(?:scheduled|manual)$/;
const INVOKED_SKILL_OPEN_TAG_PREFIX = "<t3_invoked_skill";
const INVOKED_SKILL_CLOSE_TAG_PATTERN = /<\/t3_invoked_skill\s*>/gi;
const XML_ATTR_PATTERN = /\s+([a-zA-Z_][a-zA-Z0-9_:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const FENCE_OPEN_PATTERN = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)/;

function unescapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function parseInvokedSkillProtocolName(rawAttrs: string): string | null {
  const attrs = new Map<string, string>();
  let consumed = 0;
  XML_ATTR_PATTERN.lastIndex = 0;
  while (true) {
    const match = XML_ATTR_PATTERN.exec(rawAttrs);
    if (match === null) break;
    if (match.index !== consumed) return null;
    consumed = XML_ATTR_PATTERN.lastIndex;
    attrs.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? "");
  }
  if (rawAttrs.slice(consumed).trim().length > 0) return null;
  const rawName = attrs.get("name");
  const rawDir = attrs.get("dir");
  const rawLocalExec = attrs.get("local_execution_available")?.toLowerCase();
  if (
    rawName === undefined ||
    rawDir === undefined ||
    (rawLocalExec !== "true" && rawLocalExec !== "false")
  ) {
    return null;
  }
  const decoded = unescapeXmlAttribute(rawName).trim();
  return decoded.length > 0 ? decoded : null;
}

function findTagOpenEnd(text: string, startIndex: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function findFencedCodeBlockEnd(
  text: string,
  lineStart: number,
  fenceChar: "`" | "~",
  fenceLength: number,
): number {
  let pos = text.indexOf("\n", lineStart);
  if (pos === -1) return text.length;
  pos += 1;
  while (pos < text.length) {
    const nextNewline = text.indexOf("\n", pos);
    const lineEnd = nextNewline === -1 ? text.length : nextNewline;
    const line = text.slice(pos, lineEnd).replace(/\r$/, "");
    let indent = 0;
    while (indent < 3 && indent < line.length && line[indent] === " ") indent += 1;
    let count = 0;
    while (indent + count < line.length && line[indent + count] === fenceChar) count += 1;
    if (count >= fenceLength && line.slice(indent + count).trim().length === 0) {
      return nextNewline === -1 ? text.length : nextNewline + 1;
    }
    if (nextNewline === -1) return text.length;
    pos = nextNewline + 1;
  }
  return text.length;
}

function findInlineCodeSpanEnd(text: string, start: number): number {
  let tickCount = 0;
  while (start + tickCount < text.length && text[start + tickCount] === "`") {
    tickCount += 1;
  }
  let pos = start + tickCount;
  while (pos < text.length) {
    if (text[pos] === "`") {
      let run = 0;
      while (pos + run < text.length && text[pos + run] === "`") run += 1;
      if (run === tickCount) return pos + run;
      pos += run;
    } else {
      pos += 1;
    }
  }
  return -1;
}

interface InvokedSkillWrapperSpan {
  readonly start: number;
  readonly end: number;
  readonly skillName: string;
}

function findInvokedSkillWrapperSpans(text: string): Array<InvokedSkillWrapperSpan> {
  const spans: Array<InvokedSkillWrapperSpan> = [];
  const lower = text.toLowerCase();
  let pos = 0;

  while (pos < text.length) {
    // Skip fenced code blocks starting at a line boundary.
    if (pos === 0 || text[pos - 1] === "\n") {
      const lineEnd = text.indexOf("\n", pos);
      const line = text.slice(pos, lineEnd === -1 ? text.length : lineEnd);
      const fenceMatch = FENCE_OPEN_PATTERN.exec(line);
      if (fenceMatch !== null) {
        const fence = fenceMatch[1]!;
        const fenceChar = fence[0] as "`" | "~";
        const info = fenceMatch[2] ?? "";
        if (fenceChar === "~" || !info.includes("`")) {
          pos = findFencedCodeBlockEnd(text, pos, fenceChar, fence.length);
          continue;
        }
      }
    }

    // Skip inline backtick code spans.
    if (text[pos] === "`") {
      const closeEnd = findInlineCodeSpanEnd(text, pos);
      if (closeEnd !== -1) {
        pos = closeEnd;
        continue;
      }
      while (pos < text.length && text[pos] === "`") pos += 1;
      continue;
    }

    // Match server-emitted `<t3_invoked_skill name="..." dir="..." local_execution_available="true|false">...</t3_invoked_skill>`.
    if (
      text[pos] === "<" &&
      lower.startsWith(INVOKED_SKILL_OPEN_TAG_PREFIX, pos) &&
      pos + INVOKED_SKILL_OPEN_TAG_PREFIX.length < text.length &&
      /\s/.test(text[pos + INVOKED_SKILL_OPEN_TAG_PREFIX.length]!)
    ) {
      const attrsStart = pos + INVOKED_SKILL_OPEN_TAG_PREFIX.length;
      const openEnd = findTagOpenEnd(text, attrsStart);
      if (openEnd !== -1) {
        const rawAttrs = text.slice(attrsStart, openEnd);
        const skillName = parseInvokedSkillProtocolName(rawAttrs);
        if (skillName !== null) {
          INVOKED_SKILL_CLOSE_TAG_PATTERN.lastIndex = openEnd + 1;
          const closeMatch = INVOKED_SKILL_CLOSE_TAG_PATTERN.exec(text);
          if (closeMatch !== null) {
            const end = closeMatch.index + closeMatch[0].length;
            spans.push({ start: pos, end, skillName });
            pos = end;
            continue;
          }
        }
      }
    }

    pos += 1;
  }

  return spans;
}

function joinAroundRemovedWrapper(before: string, after: string): string {
  const beforeEndsLine = before.length === 0 || /(?:^|\n)[ \t]*$/.test(before);
  const afterStartsLineEnd = after.length === 0 || /^[ \t]*(?:\r?\n|$)/.test(after);

  if (beforeEndsLine && afterStartsLineEnd) {
    let left = before.replace(/[ \t]+$/, "");
    let right = after.replace(/^[ \t]+/, "");

    if (left.length === 0) {
      return right.replace(/^(?:[ \t]*\r?\n)+/, "");
    }
    if (right.length === 0) {
      return left.replace(/(?:\r?\n[ \t]*)+$/, "");
    }
    const leftBreaks = left.match(/(?:\r?\n[ \t]*)+$/)?.[0] ?? "";
    const rightBreaks = right.match(/^(?:[ \t]*\r?\n)+/)?.[0] ?? "";
    const leftNewlineCount = (leftBreaks.match(/\n/g) ?? []).length;
    const rightNewlineCount = (rightBreaks.match(/\n/g) ?? []).length;
    left = left.slice(0, left.length - leftBreaks.length);
    right = right.slice(rightBreaks.length);
    if (left.length === 0) return right;
    if (right.length === 0) return left;
    const separator = leftNewlineCount >= 2 || rightNewlineCount >= 2 ? "\n\n" : "\n";
    return `${left}${separator}${right}`;
  }

  const hasSpaceBefore = /[ \t]+$/.test(before);
  const hasSpaceAfter = /^[ \t]+/.test(after);
  const left = before.replace(/[ \t]+$/, "");
  const right = after.replace(/^[ \t]+/, "");
  if (
    left.length > 0 &&
    right.length > 0 &&
    !left.endsWith("\n") &&
    !right.startsWith("\n") &&
    !right.startsWith("\r\n") &&
    (hasSpaceBefore || hasSpaceAfter)
  ) {
    return `${left} ${right}`;
  }
  return `${left}${right}`;
}

function startsWithSkillInvocation(text: string, skillName: string): boolean {
  const trimmed = text.trimStart();
  if (trimmed.length === 0) return false;
  const trigger = trimmed[0];
  if (trigger !== "/" && trigger !== "$") return false;
  const afterTrigger = trimmed.slice(1);
  if (!afterTrigger.toLowerCase().startsWith(skillName.toLowerCase())) return false;
  const boundary = afterTrigger[skillName.length];
  return boundary === undefined || /\s/.test(boundary);
}

export function stripInvokedSkillWrappers(text: string): string {
  if (!/<t3_invoked_skill\s/i.test(text)) return text;
  const spans = findInvokedSkillWrapperSpans(text);
  if (spans.length === 0) return text;

  const firstSkillName = spans[0]!.skillName;
  let remaining = text.slice(0, spans[0]!.start);
  for (let i = 0; i < spans.length; i += 1) {
    const nextStart = i + 1 < spans.length ? spans[i + 1]!.start : text.length;
    const segment = text.slice(spans[i]!.end, nextStart);
    remaining = joinAroundRemovedWrapper(remaining, segment);
  }

  if (startsWithSkillInvocation(remaining, firstSkillName)) return remaining;
  return remaining.length > 0 ? `/${firstSkillName} ${remaining}` : `/${firstSkillName}`;
}

export function fileQuotePreview(record: ReviewCommentContextRecord) {
  // A selection within an excerpt can have a zero-based index relative to that excerpt.
  const firstLine = Number(/^L(\d+)/u.exec(record.rangeLabel)?.[1]) || record.startIndex + 1;
  const lines = record.diff.split(/\r?\n/, 2).map((text, offset) => ({
    number: firstLine + offset,
    text,
  }));
  return {
    lines,
    code: lines.some((line) => line.text.length > 1_000)
      ? null
      : lines.map((line) => line.text).join("\n"),
  };
}

export function splitUserMessageFileQuotes(
  source: string,
  records?: readonly ComposerContextRecord[],
) {
  const quotes: { record: ReviewCommentContextRecord; start: number }[] = [];
  if (!records?.some((record) => record.kind === "review-comment")) {
    return { text: source, quotes };
  }
  let text = "";
  let cursor = 0;
  for (const ref of collectComposerContextReferences(source)) {
    if (ref.kind !== "review-comment") continue;
    const record = records.find((item) => item.contextId === ref.contextId);
    if (
      record?.kind !== "review-comment" ||
      !("sectionId" in record) ||
      record.pullRequest ||
      !isFileQuoteReviewComment(record)
    ) {
      continue;
    }
    quotes.push({ record, start: ref.start });
    text += source.slice(cursor, ref.start);
    cursor = ref.end;
    if (source[cursor] === " " && (!text || text.endsWith(" "))) cursor++;
  }
  return { text: text + source.slice(cursor), quotes };
}

export function resolveUserMessageFileCards(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}): ReadonlyArray<ChatFileAttachment> | null {
  const files = message.attachments.filter(
    (attachment): attachment is ChatFileAttachment =>
      attachment.type === "file" &&
      imageMimeType(attachment) === null &&
      videoMimeType(attachment) === null &&
      filePreviewKind(attachment) !== "audio",
  );
  if (files.length === 0 || files.length !== message.attachments.length) return null;
  const fileIds = new Set(files.map((file) => file.id));
  const remaining = replaceComposerContextReferences(message.text, (reference) => {
    const record = message.context?.records.find((item) => item.contextId === reference.contextId);
    return reference.kind === "file" &&
      record?.kind === "file" &&
      "attachmentId" in record &&
      fileIds.has(record.attachmentId)
      ? ""
      : reference.label || reference.kind;
  });
  return remaining.trim() === "" ? files : null;
}

export function resolveUserMessagePresentation(message: {
  readonly id?: string;
  readonly role: string;
  readonly text: string;
  readonly createdBy?: OrchestrationV2Actor;
  readonly creationSource?: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly context?: { readonly guest?: GuestMessageAttribution | undefined } | undefined;
}): {
  readonly text: string;
  readonly attribution: "automation" | "agent" | "t3code" | "guest" | null;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
  /** Set when `attribution` is "guest". */
  readonly guestName?: string;
} {
  if (message.role !== "user") {
    return { text: message.text, attribution: null, scheduledTaskId: undefined };
  }
  // The stored text names the guest for the agent; people see the guest's own words.
  const guest = message.context?.guest;
  if (guest !== undefined) {
    return {
      text: stripInvokedSkillWrappers(guest.text),
      attribution: "guest",
      scheduledTaskId: undefined,
      guestName: guest.name,
    };
  }
  if (message.scheduledTaskId !== undefined) {
    return {
      text: stripInvokedSkillWrappers(message.text),
      attribution: "automation",
      scheduledTaskId: message.scheduledTaskId,
    };
  }
  const legacyPrefix = LEGACY_AUTOMATION_PREFIX.exec(message.text);
  const legacyTaskId = legacyPrefix
    ? LEGACY_AUTOMATION_MESSAGE_ID.exec(message.id ?? "")?.[1]
    : undefined;
  if (legacyPrefix !== null && (legacyTaskId !== undefined || message.createdBy === "agent")) {
    return {
      text: stripInvokedSkillWrappers(message.text.slice(legacyPrefix[0].length)),
      attribution: "automation",
      scheduledTaskId: legacyTaskId === undefined ? undefined : ScheduledTaskId.make(legacyTaskId),
    };
  }
  return {
    // The agent needs words to start a turn; people sent only the attachments.
    text: isAttachmentOnlyBootstrapPrompt(message.text)
      ? ""
      : stripInvokedSkillWrappers(message.text),
    attribution:
      message.createdBy !== "agent"
        ? null
        : message.creationSource === "server"
          ? "t3code"
          : "agent",
    scheduledTaskId: undefined,
  };
}

type GroupableUserMessage = Parameters<typeof resolveUserMessagePresentation>[0] & {
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
};

function isSteerIntent(intent: OrchestrationV2UserMessageInputIntent | undefined) {
  return intent === "steer" || intent === "promoted_queued_to_steer";
}

/** What the label on a user message says about its delivery, or null for no label. */
export function resolveUserMessageDelivery(input: {
  readonly intent: OrchestrationV2UserMessageInputIntent | undefined;
  readonly status: OrchestrationV2TurnItem["status"] | undefined;
  readonly continuesSteer: boolean;
}): {
  readonly isSteer: boolean;
  readonly state: "unread" | "cancelled" | "failed" | "delivered";
} | null {
  const isSteer = isSteerIntent(input.intent);
  // A queued message whose turn could not start is failed.
  if (input.status === "failed") return { isSteer, state: "failed" };
  if (!isSteer) return null;
  if (input.status === "cancelled") return { isSteer, state: "cancelled" };
  if (input.continuesSteer) return null;
  return { isSteer, state: input.status === "pending" ? "unread" : "delivered" };
}

export function resolveUserMessageGrouping(
  message: GroupableUserMessage | undefined,
  previous: GroupableUserMessage | undefined,
  next: GroupableUserMessage | undefined,
) {
  const isOwnMessage = (value: GroupableUserMessage | undefined) =>
    value?.role === "user" && resolveUserMessagePresentation(value).attribution === null;
  const isSteer = (value: GroupableUserMessage | undefined) => isSteerIntent(value?.inputIntent);
  const groupedWithPrevious = isOwnMessage(message) && isOwnMessage(previous);
  return {
    groupedWithPrevious,
    groupedWithNext: isOwnMessage(message) && isOwnMessage(next),
    continuesSteer: groupedWithPrevious && isSteer(message) && isSteer(previous),
  };
}
