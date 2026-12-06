import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { StatBlock } from "./DiagnosticsSettings";

it("names diagnostics stat details buttons in the selected language", async () => {
  const original = getClientSettings();
  __setClientSettingsForTests({ ...original, uiLanguage: "zh-CN" });
  using _restore = { [Symbol.dispose]: () => __setClientSettingsForTests(original) };

  await using _screen = await render(<StatBlock label="内存" value="1 GB" tooltip="总内存" />);

  await expect
    .element(page.getByRole("button", { name: /内存/ }))
    .toHaveAccessibleName("内存 详情");
});
