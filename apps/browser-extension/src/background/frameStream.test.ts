import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { BrowserApi } from "../shared/browserApi.ts";
import type { BridgeFrame, ViewerStateMessage } from "../shared/protocol.ts";
import { FrameStream } from "./frameStream.ts";

const JPEG_DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

const viewerState = (overrides: Partial<ViewerStateMessage> = {}): ViewerStateMessage => ({
  type: "bridge.viewerState",
  threadId: "thread",
  tabId: "tab",
  activeViewers: 1,
  paused: false,
  maxWidth: 800,
  maxHeight: 600,
  quality: 70,
  ...overrides,
});

const setup = (options: {
  readonly capture?: () => Promise<string>;
  readonly warmup?: () => Promise<void>;
  readonly isPaused?: () => boolean;
}) => {
  const captureTab = vi.fn(options.capture ?? (async () => JPEG_DATA_URL));
  const warmup = vi.fn(options.warmup ?? (async () => undefined));
  const frames: BridgeFrame[] = [];
  const api = { tabs: { captureTab, warmup } } as unknown as BrowserApi;
  const stream = new FrameStream({
    api,
    resolveBrowserTab: () => 7,
    isPaused: options.isPaused ?? (() => false),
    sendFrame: (frame) => frames.push(frame),
    throttleMs: 350,
  });
  return { stream, captureTab, warmup, frames };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("FrameStream", () => {
  it("captures nothing and schedules nothing with zero active viewers", async () => {
    vi.useFakeTimers();
    const { stream, captureTab } = setup({});
    stream.setViewerState(viewerState({ activeViewers: 0, paused: true }));
    stream.requestCapture("thread", "tab");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).not.toHaveBeenCalled();
  });

  it("captures nothing while the viewer is paused", async () => {
    vi.useFakeTimers();
    const { stream, captureTab } = setup({});
    stream.setViewerState(viewerState({ paused: true }));
    stream.requestCapture("thread", "tab");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).not.toHaveBeenCalled();
  });

  it("captures nothing while the kill switch is on", async () => {
    vi.useFakeTimers();
    let paused = true;
    const { stream, captureTab } = setup({ isPaused: () => paused });
    stream.setViewerState(viewerState());
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).not.toHaveBeenCalled();

    paused = false;
    stream.requestCapture("thread", "tab");
    await vi.advanceTimersByTimeAsync(350);
    expect(captureTab).toHaveBeenCalledTimes(1);
  });

  it("throttles event-driven captures and sends the JPEG frame", async () => {
    vi.useFakeTimers();
    const { stream, captureTab, frames } = setup({});
    stream.setViewerState(viewerState());
    stream.requestCapture("thread", "tab");
    stream.requestCapture("thread", "tab");
    expect(captureTab).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(349);
    expect(captureTab).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(captureTab).toHaveBeenCalledTimes(1);
    expect(captureTab).toHaveBeenCalledWith(7, { format: "jpeg", quality: 70 });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      type: "bridge.frame",
      threadId: "thread",
      tabId: "tab",
      mimeType: "image/jpeg",
      data: "/9j/4AAQSkZJRg==",
      width: 800,
      height: 600,
    });

    // Capture only follows events; there is no interval behind it.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).toHaveBeenCalledTimes(1);
  });

  it("warms the tab and retries once when capture fails", async () => {
    vi.useFakeTimers();
    const captureTab = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("tab not ready"))
      .mockResolvedValue(JPEG_DATA_URL);
    const { stream, warmup, frames } = setup({
      capture: captureTab,
    });
    stream.setViewerState(viewerState());
    await vi.advanceTimersByTimeAsync(350);
    expect(warmup).toHaveBeenCalledWith(7);
    expect(captureTab).toHaveBeenCalledTimes(2);
    expect(frames).toHaveLength(1);
  });

  it("stops capturing after the viewer state drops to zero", async () => {
    vi.useFakeTimers();
    const { stream, captureTab } = setup({});
    stream.setViewerState(viewerState());
    stream.setViewerState(viewerState({ activeViewers: 0, paused: true }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(captureTab).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
