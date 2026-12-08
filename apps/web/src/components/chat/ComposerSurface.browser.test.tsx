import "~/index.css";

import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerSurface, composerMainSurfaceClassName } from "./ComposerSurface";

function ComposerFixture({
  banner = "attached",
}: {
  readonly banner?: "attached" | "detached" | "none";
}) {
  return (
    <ComposerSurface.Shell>
      <ComposerSurface.Host>
        <div className="relative z-10">
          {banner === "attached" ? (
            <ComposerBanner.Dock>
              <ComposerBanner.Root>
                <ComposerBanner.Row>
                  <ComposerBanner.Content>Attached banner</ComposerBanner.Content>
                </ComposerBanner.Row>
              </ComposerBanner.Root>
            </ComposerBanner.Dock>
          ) : banner === "detached" ? (
            <ComposerBanner.Root detached>
              <ComposerBanner.Row>
                <ComposerBanner.Content>Detached banner</ComposerBanner.Content>
              </ComposerBanner.Row>
            </ComposerBanner.Root>
          ) : null}
          <div className="relative">
            <ComposerSurface.MainBackdrop />
            <div data-chat-composer-main-surface="true" className={composerMainSurfaceClassName()}>
              <div contentEditable suppressContentEditableWarning>
                Composer input
              </div>
            </div>
          </div>
        </div>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>
  );
}

describe("ComposerSurface", () => {
  it("keeps backdrop-filter on MainBackdrop and avoids mask-image on attached banners", async () => {
    await using screen = await render(<ComposerFixture banner="attached" />, {
      router: false,
      locale: false,
    });
    const { container } = screen;

    const backdrop = container.querySelector<HTMLElement>('[data-slot="composer-main-backdrop"]');
    const mainSurface = container.querySelector<HTMLElement>(
      '[data-chat-composer-main-surface="true"]',
    );
    const attachedBanner = container.querySelector<HTMLElement>(
      '[data-composer-banner-surface="attached"]',
    );

    expect(backdrop).not.toBeNull();
    expect(mainSurface).not.toBeNull();
    expect(attachedBanner).not.toBeNull();

    const backdropStyle = getComputedStyle(backdrop!);
    expect(backdropStyle.display).toBe("block");
    expect(backdropStyle.backdropFilter).toContain("blur(");

    const mainSurfaceStyle = getComputedStyle(mainSurface!);
    expect(mainSurfaceStyle.backdropFilter).toBe("none");

    const bannerBeforeStyle = getComputedStyle(attachedBanner!, "::before");
    expect(bannerBeforeStyle.maskImage).toBe("none");
    expect(bannerBeforeStyle.backdropFilter).toContain("blur(");
    expect(bannerBeforeStyle.bottom).toBe("16px");
    expect(bannerBeforeStyle.borderBottomWidth).toBe("0px");
    expect(bannerBeforeStyle.boxShadow).toBe("none");
  });

  it("hides MainBackdrop without an attached banner and keeps detached banner full-bleed", async () => {
    await using screen = await render(<ComposerFixture banner="none" />, {
      router: false,
      locale: false,
    });
    const { container } = screen;

    const backdrop = container.querySelector<HTMLElement>('[data-slot="composer-main-backdrop"]');
    expect(backdrop).not.toBeNull();
    expect(getComputedStyle(backdrop!).display).toBe("none");

    await screen.rerender(<ComposerFixture banner="detached" />);
    expect(getComputedStyle(backdrop!).display).toBe("none");

    const detachedBanner = container.querySelector<HTMLElement>(
      '[data-composer-banner-surface="detached"]',
    );
    expect(detachedBanner).not.toBeNull();
    const detachedBeforeStyle = getComputedStyle(detachedBanner!, "::before");
    expect(detachedBeforeStyle.bottom).toBe("0px");
    expect(detachedBeforeStyle.borderBottomWidth).toBe("1px");
  });
});
