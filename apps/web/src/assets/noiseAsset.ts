import type { DeviceMediaTransport } from "@t3tools/client-runtime/device/hub-access";
import {
  AssetCreateUrlResult,
  isSignedAssetNoisePath,
  NOISE_HTTP_ORIGIN,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpClient } from "effect/http";

const signedAssetPath = Schema.is(AssetCreateUrlResult.fields.relativeUrl);
class NoiseAssetError extends Schema.TaggedError<
  NoiseAssetError,
  { readonly brand: unique symbol }
>()("NoiseAssetError", {}) {}
const invalid = () => new NoiseAssetError({});

type NoiseHttpAssetOutcome =
  | { readonly _tag: "ok"; readonly blob: Blob }
  | { readonly _tag: "denied" }
  | { readonly _tag: "fallback" };

const downloadViaNoiseHttp = Effect.fn("web.downloadNoiseAsset.inline")(
  function* (noiseHttpClient: HttpClient.HttpClient, path: string) {
    const response = yield* noiseHttpClient.get(NOISE_HTTP_ORIGIN + path);
    if (response.status !== 200) {
      return { _tag: "denied" } as const;
    }
    const type = (response.headers["content-type"] ?? "").split(";", 1)[0] ?? "";
    const buffer = yield* response.arrayBuffer;
    return { _tag: "ok", blob: new Blob([buffer], { type }) } as const;
  },
  // Fall back to dedicated media transport on transport/size/unsupported errors, not 403/404.
  Effect.orElseSucceed((): NoiseHttpAssetOutcome => ({ _tag: "fallback" })),
);

export const downloadNoiseAsset = Effect.fn("web.downloadNoiseAsset")(function* (
  media: DeviceMediaTransport | undefined,
  path: string,
  noiseHttpClient?: HttpClient.HttpClient,
) {
  if (!signedAssetPath(path)) return yield* invalid();
  if (noiseHttpClient !== undefined && isSignedAssetNoisePath(path)) {
    const inline = yield* downloadViaNoiseHttp(noiseHttpClient, path);
    if (inline._tag === "ok") return inline.blob;
    if (inline._tag === "denied") return yield* invalid();
  }
  if (!media) return yield* invalid();
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await media.fetch("https://noise.invalid" + path, { signal });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw invalid();
      }
      const blob = await response.blob();
      return blob.slice(0, blob.size, blob.type.split(";", 1)[0]);
    },
    catch: invalid,
  });
});

export function localAssetUrl(blob: Blob) {
  // Active files need an opaque origin even when opened independently of the sandboxed preview.
  if (blob.type === "text/html" || blob.type === "image/svg+xml") {
    return Effect.tryPromise({
      try: () =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () =>
            typeof reader.result === "string" ? resolve(reader.result) : reject(invalid());
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        }),
      catch: invalid,
    });
  }
  const passive =
    /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf|text\/plain)$/i.test(
      blob.type,
    );
  return Effect.sync(() =>
    URL.createObjectURL(passive ? blob : blob.slice(0, blob.size, "application/octet-stream")),
  );
}
