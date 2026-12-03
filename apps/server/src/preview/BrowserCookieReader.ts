import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

export type BrowserCookieFallback = (
  urls: ReadonlyArray<string>,
  profileId?: string,
) => Effect.Effect<Readonly<Record<string, string>>>;

export class BrowserCookieReader extends Context.Reference<{
  readonly readCookies: (
    urls: ReadonlyArray<string>,
    profileId?: string,
    runtime?: "server",
  ) => Effect.Effect<Readonly<Record<string, string>>>;
  readonly registerFallback: (fallback: BrowserCookieFallback | null) => Effect.Effect<void>;
}>("t3/preview/BrowserCookieReader", {
  defaultValue: () => ({
    readCookies: () => Effect.succeed({}),
    registerFallback: () => Effect.void,
  }),
}) {}

const make = Effect.gen(function* () {
  const desktopChannel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  let fallback: BrowserCookieFallback | null = null;

  return {
    readCookies: Effect.fn("BrowserCookieReader.readCookies")(function* (
      urls: ReadonlyArray<string>,
      profileId?: string,
      runtime?: "server",
    ) {
      if (urls.length === 0) return {};
      const merged: Record<string, string> = {};
      if (desktopChannel.available && runtime !== "server") {
        const fromDesktop = yield* desktopChannel.readCookies({
          environmentId,
          urls,
          ...(profileId === undefined ? {} : { profileId }),
        });
        for (const [url, cookie] of Object.entries(fromDesktop)) {
          if (cookie.length > 0) merged[url] = cookie;
        }
      }
      const missing = urls.filter((url) => !(url in merged));
      // Default desktop cookies and explicit server profiles belong to separate browsers.
      if (
        (!desktopChannel.available || runtime === "server") &&
        missing.length > 0 &&
        fallback !== null
      ) {
        const fromServer = yield* fallback(missing, profileId).pipe(
          Effect.orElseSucceed(() => ({})),
        );
        for (const [url, cookie] of Object.entries(fromServer)) {
          if (cookie.length > 0 && !(url in merged)) merged[url] = cookie;
        }
      }
      return merged;
    }),
    registerFallback: (next: BrowserCookieFallback | null) =>
      Effect.sync(() => {
        fallback = next;
      }),
  };
});

export const layer = Layer.effect(BrowserCookieReader, make);
