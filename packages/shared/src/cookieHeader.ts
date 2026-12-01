/** The parts of a cookie a browser exposes when building a Cookie request header. */
export interface CookieHeaderEntry {
  readonly name: string;
  readonly value: string;
}

/**
 * Formats cookies as `name=value; name=value`, dropping entries that cannot be sent in an HTTP
 * header. HTTP header values are byte strings; one non-ASCII cookie on the domain (a localized
 * preference, for example) would otherwise make the whole request throw.
 */
export function formatCookieHeader(entries: ReadonlyArray<CookieHeaderEntry>): string {
  return entries
    .filter(
      (entry) =>
        entry.name.length > 0 &&
        /^[\x21-\x7e]+$/.test(entry.name) &&
        /^[\x20-\x7e]*$/.test(entry.value),
    )
    .map((entry) => `${entry.name}=${entry.value}`)
    .join("; ");
}
