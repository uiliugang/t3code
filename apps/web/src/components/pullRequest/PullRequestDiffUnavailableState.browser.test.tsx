import { EnvironmentId, SourceControlProviderKind, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const { openLink, useOpenLink } = vi.hoisted(() => {
  const openLink = vi.fn(async () => {});
  return { openLink, useOpenLink: vi.fn((_threadRef: unknown) => openLink) };
});
vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink }));

import { render } from "../../../test/render";
import { PullRequestDiffUnavailableState } from "./PullRequestDiffUnavailableState";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

it("opens the host through the link-target setting, not a popup", async () => {
  await using screen = await render(
    <PullRequestDiffUnavailableState
      error="rate limit"
      provider={SourceControlProviderKind.make("github")}
      url="https://github.com/owner/repo/pull/1"
      threadRef={threadRef}
      onRetry={() => {}}
    />,
  );
  const link = screen.container.querySelector("a")!;
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  link.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
  expect(useOpenLink).toHaveBeenCalledWith(threadRef);
  expect(openLink).toHaveBeenCalledWith("https://github.com/owner/repo/pull/1", {
    event: expect.anything(),
  });
});

it.each([
  {
    error: "rate limit exceeded",
    provider: "meituan",
    title: "Meituan Code 请求频率已达上限",
    description:
      "Meituan Code 暂时限制了请求，无法加载差异。请稍后重试，或在 Meituan Code 查看更改。",
  },
  {
    error: "Connection failed",
    provider: "github",
    title: "无法加载更改",
    description: "当前环境无法加载此合并请求的差异。请重试，或在 GitHub 查看更改。",
  },
  {
    error: "Could not reach GitHub at github.com.",
    provider: "github",
    title: "当前环境无法连接 GitHub",
    description: "请检查当前环境到 GitHub 的网络连接，然后重试，或在浏览器中打开 GitHub。",
  },
])(
  "localizes $error and preserves the host name",
  async ({ error, provider, title, description }) => {
    await using screen = await render(
      <PullRequestDiffUnavailableState
        error={error}
        provider={SourceControlProviderKind.make(provider)}
        url="https://example.com/owner/repo/pull/1"
        threadRef={threadRef}
        onRetry={() => {}}
      />,
      { locale: "zh" },
    );
    await expect.element(screen.getByText(title, { exact: true })).toBeVisible();
    await expect.element(screen.getByText(description, { exact: true })).toBeVisible();
  },
);
