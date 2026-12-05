import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { setPrivacyModeEnabled } from "../privacy/privacyMode";
import { ThreadSearchMatchExcerpt } from "./ThreadSearchMatch";

it("replaces a raw message excerpt but keeps the speaker label", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await render(
    <ThreadSearchMatchExcerpt
      match={{ source: "user", snippet: "SENTINEL MESSAGE EXCERPT", query: "excerpt" }}
    />,
  );

  expect(screen.container.textContent).not.toContain("SENTINEL MESSAGE EXCERPT");
  expect(screen.container.textContent).toContain("Hidden in privacy mode");
  expect(screen.container.textContent).toContain("You:");
});
