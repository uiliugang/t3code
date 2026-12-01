import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as BrowserCookieReader from "./BrowserCookieReader.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

const environment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed("env-local"),
  getDescriptor: Effect.die("unused"),
} as never);

const desktop = (available: boolean, cookies: Readonly<Record<string, string>>) =>
  Layer.succeed(DesktopBrowserChannel.DesktopBrowserChannel, {
    available,
    readCookies: () => Effect.succeed(cookies),
  } as never);

const layer = (available: boolean, cookies: Readonly<Record<string, string>>) =>
  BrowserCookieReader.layer.pipe(
    Layer.provide(desktop(available, cookies)),
    Layer.provide(environment),
  );

describe("BrowserCookieReader", () => {
  it.effect("does not launch the Playwright profile while the desktop browser is attached", () =>
    Effect.gen(function* () {
      const fallback = vi.fn(() => Effect.succeed({ "https://friday.example/": "f=1" }));
      const reader = yield* BrowserCookieReader.BrowserCookieReader;
      yield* reader.registerFallback(fallback);

      const cookies = yield* reader.readCookies([
        "https://catpaw.example/",
        "https://friday.example/",
      ]);

      expect(cookies).toEqual({ "https://catpaw.example/": "c=1" });
      expect(fallback).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer(true, { "https://catpaw.example/": "c=1" }))),
  );

  it.effect("uses the Playwright profile when no desktop browser is attached", () =>
    Effect.gen(function* () {
      const fallback = vi.fn((urls: ReadonlyArray<string>) =>
        Effect.succeed(Object.fromEntries(urls.map((url) => [url, "server=1"]))),
      );
      const reader = yield* BrowserCookieReader.BrowserCookieReader;
      yield* reader.registerFallback(fallback);

      const urls = ["https://catpaw.example/", "https://friday.example/"];
      const cookies = yield* reader.readCookies(urls);

      expect(cookies).toEqual({
        "https://catpaw.example/": "server=1",
        "https://friday.example/": "server=1",
      });
      expect(fallback).toHaveBeenCalledWith(urls, undefined);
    }).pipe(Effect.provide(layer(false, {}))),
  );
});
