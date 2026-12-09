import { describe, expect, it } from "vite-plus/test";

import type { BrowserApi, WebRequestDetails, WebRequestFilter } from "../shared/browserApi.ts";
import { DiagnosticsRecorder } from "./diagnostics.ts";

type Listener = (details: WebRequestDetails) => void;

const makeApi = () => {
  const calls: Array<{ event: string; filter: WebRequestFilter }> = [];
  const completed: Listener[] = [];
  const errors: Listener[] = [];
  const event = (name: string, sink: Listener[]) => ({
    addListener: (listener: Listener, filter: WebRequestFilter) => {
      calls.push({ event: name, filter });
      sink.push(listener);
    },
    removeListener: () => undefined,
  });
  const api = {
    webRequest: {
      onCompleted: event("completed", completed),
      onErrorOccurred: event("error", errors),
    },
  } as unknown as BrowserApi;
  return { api, calls, completed, errors };
};

describe("DiagnosticsRecorder", () => {
  it("passes the required <all_urls> filter to every webRequest listener", () => {
    const { api, calls } = makeApi();
    const recorder = new DiagnosticsRecorder({
      api,
      lookup: () => undefined,
      emit: () => undefined,
    });

    recorder.install();

    expect(calls).toEqual([
      { event: "completed", filter: { urls: ["<all_urls>"] } },
      { event: "error", filter: { urls: ["<all_urls>"] } },
    ]);
  });

  it("emits a failed entry only for a managed tab", () => {
    const { api, errors } = makeApi();
    const emitted: unknown[] = [];
    const recorder = new DiagnosticsRecorder({
      api,
      lookup: (browserTabId) =>
        browserTabId === 7 ? { threadId: "thread-1", tabId: "tab-1" } : undefined,
      emit: (_target, entry) => emitted.push(entry),
      now: () => 0,
    });
    recorder.install();

    errors[0]!({
      tabId: 7,
      url: "https://example.com/app.js",
      method: "GET",
      error: "NetworkError",
    });
    errors[0]!({ tabId: 9, url: "https://other.example/x", method: "GET", error: "NetworkError" });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      url: "https://example.com/app.js",
      method: "GET",
      failed: true,
      errorText: "NetworkError",
    });
  });
});
