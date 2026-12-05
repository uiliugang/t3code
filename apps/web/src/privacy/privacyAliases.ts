const ALIAS_LENGTH = 5;
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * A stable, opaque label code for a scoped project or thread key. The same key
 * always reads the same in every window, and the code carries no part of the
 * real title. Codes are short enough to read aloud during a walkthrough.
 */
export function privacyAliasCode(scopedKey: string): string {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < scopedKey.length; index += 1) {
    hash ^= scopedKey.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return (hash >>> 0).toString(36).toUpperCase().padStart(ALIAS_LENGTH, "0").slice(-ALIAS_LENGTH);
}
