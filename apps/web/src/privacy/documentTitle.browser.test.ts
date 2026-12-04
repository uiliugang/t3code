import { expect, it } from "vite-plus/test";

import { startDocumentTitle } from "../appInit";
import { APP_DISPLAY_NAME } from "../branding";
import { setPrivacyModeEnabled } from "./privacyMode";

it("keeps the window and Alt+Tab title generic while privacy mode is on", () => {
  setPrivacyModeEnabled(true);
  using _restore = {
    [Symbol.dispose]() {
      setPrivacyModeEnabled(false);
    },
  };
  document.title = "TOP SECRET THREAD TITLE";

  const router = {
    state: { matches: [] },
    subscribe: () => () => {},
  } as unknown as Parameters<typeof startDocumentTitle>[0];
  startDocumentTitle(router);

  expect(document.title).toBe(APP_DISPLAY_NAME);
  expect(document.title).not.toContain("SECRET");
});
