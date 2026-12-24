import { RequirementIssueError } from "@t3tools/contracts";
import { isMsg, msg, mSource, type M, type Msg } from "gt-i18n";
import * as Schema from "effect/Schema";

/** What `msg()` returns: plain text, or an object that carries the text's values or context. */
export type Marked = string | Msg;
export const Marked = Schema.Union([Schema.String, Schema.declare(isMsg)]);
export const isMarked = Schema.is(Marked);

/**
 * One or more `msg()` sentences shown together, joined by a space. Errors carry it beside
 * their English `message` so logs and English comparisons keep working.
 */
export type MarkedText = ReadonlyArray<Marked>;
export const MarkedText = Schema.Array(Marked);
const isMarkedText = Schema.is(MarkedText);

export function markedTextEnglish(text: MarkedText): string {
  return resolveMarkedText(text);
}

export function resolveMarkedText(text: MarkedText, resolve: M = mSource): string {
  return text.map((sentence) => resolve(sentence)).join(" ");
}

/** `detail` in English plus the marked text, for errors whose `message` reads `detail`. */
export function translatableDetail(...text: MarkedText): {
  readonly detail: string;
  readonly i18nMessage: MarkedText;
} {
  return { detail: markedTextEnglish(text), i18nMessage: text };
}

/** `message` in English plus the marked text. */
export function translatableMessage(...text: MarkedText): {
  readonly message: string;
  readonly i18nMessage: MarkedText;
} {
  return { message: markedTextEnglish(text), i18nMessage: text };
}

const isRequirementIssueError = Schema.is(RequirementIssueError);

function requirementIssueErrorI18nMessage(error: RequirementIssueError): MarkedText {
  switch (error.reason) {
    case "unsupported":
      return [msg("This environment does not support this issue operation.")];
    case "invalid-target":
      return [msg("Configure an issue source for this project first.")];
    case "invalid-state":
      return [msg("This transition is no longer available. Refresh the issue.")];
    case "validation":
      return [msg("Some issue fields need attention. Check the highlighted fields.")];
    case "outcome-unknown":
      return [msg("The request may have succeeded. Check the source before submitting again.")];
    default:
      if (error.operation === "repository") {
        return [
          msg(
            "Could not resolve this project's repository. Check that its workspace exists and is a Git repository.",
          ),
        ];
      }
      if (error.operation === "discovery") {
        return [
          msg(
            "Could not discover issue sources for this repository. Check its issue associations or configure a source in Requirements settings.",
          ),
        ];
      }
      return [
        msg("Could not access issues on this environment. Check the connection or try again."),
      ];
  }
}

export function errorI18nMessage(error: unknown): MarkedText | undefined {
  if (typeof error === "object" && error !== null && "i18nMessage" in error) {
    const text = error.i18nMessage;
    if (isMarkedText(text)) return text;
  }
  return isRequirementIssueError(error) ? requirementIssueErrorI18nMessage(error) : undefined;
}

/**
 * What to show for an error: its marked text in the active language when it has one,
 * otherwise its non-empty `message`, otherwise null.
 */
export function errorDisplayMessage(error: unknown, resolve: M = mSource): string | null {
  const text = errorI18nMessage(error);
  if (text !== undefined) return resolveMarkedText(text, resolve);
  if (typeof error !== "object" || error === null || !("message" in error)) return null;
  return typeof error.message === "string" && error.message.trim().length > 0
    ? error.message
    : null;
}

/**
 * A thrown `Error`'s text in the active language, its plain `message` (even empty) when it has no
 * marked text, and null for anything that is not an `Error`.
 */
export function thrownErrorMessage(error: unknown, resolve: M = mSource): string | null {
  if (!(error instanceof Error)) return null;
  const text = errorI18nMessage(error);
  return text === undefined ? error.message : resolveMarkedText(text, resolve);
}

/** Carries another error's message, and its marked text when it has one, into `detail`. */
export function detailFromError(error: { readonly message: string }): {
  readonly detail: string;
  readonly i18nMessage?: MarkedText;
} {
  const text = errorI18nMessage(error);
  return text === undefined
    ? { detail: error.message }
    : { detail: error.message, i18nMessage: text };
}

/** Carries another error's message, and its marked text when it has one, into `message`. */
export function messageFromError(error: { readonly message: string }): {
  readonly message: string;
  readonly i18nMessage?: MarkedText;
} {
  const text = errorI18nMessage(error);
  return text === undefined
    ? { message: error.message }
    : { message: error.message, i18nMessage: text };
}

/** A plain `Error` whose `message` stays English and that carries its marked text. */
export function translatableError(
  ...text: MarkedText
): Error & { readonly i18nMessage: MarkedText } {
  return Object.assign(new Error(markedTextEnglish(text)), { i18nMessage: text });
}

/**
 * Attaches marked text to an error whose class lives in `@t3tools/contracts`, so it cannot
 * declare the field. Use only when the error's `message` is exactly that text in English.
 */
export function withI18nMessage<E extends Error>(
  error: E,
  ...text: MarkedText
): E & { readonly i18nMessage: MarkedText } {
  return Object.assign(error, { i18nMessage: text });
}
