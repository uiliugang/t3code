import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "issue creation opens the direct dialog without leaving the conversation",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("issue-side-chat");
    const thread = await t3.thread({
      project,
      title: "Keep the source conversation",
      model: "multi-turn",
      messages: ["Prepare an issue from this conversation."],
    });
    await runPromise(
      run("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], { cwd: project }),
    );
    await t3.open(thread);
    const sourceUrl = await browser.evaluate<string>("location.href");
    const detailsLabel = /^(Toggle thread details panel|切换会话详情面板)$/;
    const details = screen.getByRole("button", detailsLabel);
    await expect(details).toBeVisible();
    const detailsOpen = await browser.evaluate<boolean>(
      `document.querySelector('button[aria-label="Toggle thread details panel"], button[aria-label="切换会话详情面板"]')?.getAttribute("aria-pressed") === "true"`,
    );
    if (!detailsOpen) await details.tap();
    const create = screen.getByRole("button", /^(Create issue|创建需求)$/);
    await expect(create).toBeEnabled();
    await app.screenshot("before-issue-creation");
    await create.tap();
    const dialog = screen.getByRole("dialog", /^(New issue|新建需求)$/);
    await expect(dialog).toBeVisible();
    await expect(browser).toHaveURL(sourceUrl);
    await app.screenshot("issue-creation-dialog");
  },
);
