import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { downloadNoiseAsset } from "./noiseAsset";

it.effect(
  "only fetches signed asset paths, and preserves the MIME type for isolated previews",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const media = {
        fetch: async (url: string) => {
          calls++;
          if (!url.endsWith("/allowed.pdf")) return new Response(null, { status: 403 });
          return new Response("pdf", {
            headers: { "content-type": "application/pdf; charset=binary" },
          });
        },
        openSocket: () => {
          throw new Error("Unexpected socket");
        },
      };
      const result = yield* downloadNoiseAsset(media, "/api/assets/token/allowed.pdf");
      expect(result.type).toBe("application/pdf");
      expect(yield* Effect.promise(() => result.text())).toBe("pdf");
      expect(
        (yield* downloadNoiseAsset(media, "/api/assets/token/revoked.pdf").pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      for (const path of [
        "//untrusted.invalid/asset",
        "/api/auth/session",
        "/api/assets/token/../file",
      ]) {
        expect((yield* downloadNoiseAsset(media, path).pipe(Effect.result))._tag).toBe("Failure");
      }
      expect(calls).toBe(2);
    }),
);

it.effect(
  "reuses noiseHttpClient for small signed assets and only falls back to media on transport failures",
  () =>
    Effect.gen(function* () {
      let mediaCalls = 0;
      let rpcCalls = 0;
      const media = {
        fetch: async () => {
          mediaCalls += 1;
          return new Response("large-media", {
            headers: { "content-type": "image/png" },
          });
        },
        openSocket: () => {
          throw new Error("Unexpected socket");
        },
      };
      const noiseHttpClient = HttpClient.make((request) => {
        rpcCalls += 1;
        if (request.url.endsWith("/small.png")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("tiny-png", {
                status: 200,
                headers: { "content-type": "image/png; charset=binary" },
              }),
            ),
          );
        }
        if (request.url.endsWith("/forbidden.png")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(null, { status: 403 })),
          );
        }
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: "Oversized asset",
            }),
          }),
        );
      });

      const small = yield* downloadNoiseAsset(
        media,
        "/api/assets/token/small.png",
        noiseHttpClient,
      );
      expect(small.type).toBe("image/png");
      expect(yield* Effect.promise(() => small.text())).toBe("tiny-png");
      expect(rpcCalls).toBe(1);
      expect(mediaCalls).toBe(0);

      // Authoritative 403 from noiseHttpClient must fail directly without opening a media socket.
      expect(
        (yield* downloadNoiseAsset(media, "/api/assets/token/forbidden.png", noiseHttpClient).pipe(
          Effect.result,
        ))._tag,
      ).toBe("Failure");
      expect(rpcCalls).toBe(2);
      expect(mediaCalls).toBe(0);

      // Transport/size error from noiseHttpClient falls back cleanly to dedicated media transport.
      const large = yield* downloadNoiseAsset(
        media,
        "/api/assets/token/large.png",
        noiseHttpClient,
      );
      expect(yield* Effect.promise(() => large.text())).toBe("large-media");
      expect(rpcCalls).toBe(3);
      expect(mediaCalls).toBe(1);

      // Valid signed asset paths longer than NoiseHttpRequest's 8192-char limit skip RPC cleanly.
      const longPath = `/api/assets/${"t".repeat(9_000)}/long.png`;
      const longAsset = yield* downloadNoiseAsset(media, longPath, noiseHttpClient);
      expect(yield* Effect.promise(() => longAsset.text())).toBe("large-media");
      expect(rpcCalls).toBe(3);
      expect(mediaCalls).toBe(2);
    }),
);
