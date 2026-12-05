import { useGT } from "gt-react";

import { usePrivacyDisplay } from "../../privacy/privacyDisplay";

/** The composer's accessible name; privacy mode never composes the real thread title into it. */
export function useComposerAriaLabel(thread: { readonly title: string } | undefined): string {
  const gt = useGT();
  const privacy = usePrivacyDisplay();
  if (thread === undefined || privacy.enabled) {
    return gt({ context: "noun, label of the message input" })`Message`;
  }
  return gt`Message ${{ title: thread.title }}`;
}
