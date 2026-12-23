import { parseSemver } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const DUMBO_WEB_ENHANCEMENT_MAX_VERSION = "0.6.7";

const decodePackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.Literal("@sailor/dumbo-cdp"), version: Schema.String }),
  ),
);
const messageStart = "export function normalizeMessage(message, ownUid) {";
const messageBody = "    body: message.body ?? null,";

export const prepareEnhancedDumboWeb = Effect.fn("DumboWeb.prepareEnhancement")(function* (
  entry: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!entry) return yield* Effect.fail("Unsupported dumbo-web launcher");
  const cliDirectory = path.dirname(path.dirname(entry));
  if (
    entry !== path.join(cliDirectory, "bin", "dumbo-web.mjs") ||
    path.basename(cliDirectory) !== "dumbo-web"
  ) {
    return yield* Effect.fail("Unsupported dumbo-web layout");
  }
  const manifest = yield* fs.readFileString(path.join(path.dirname(cliDirectory), "package.json"));
  const pkg = yield* decodePackage(manifest);
  if (!parseSemver(pkg.version)) {
    return yield* Effect.fail("Unsupported dumbo-web version");
  }
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dumbo-web-" });
  const copy = path.join(temp, "dumbo-web");
  yield* fs.copy(cliDirectory, copy);
  const service = path.join(copy, "lib", "service.mjs");
  const copyEntry = path.join(copy, "bin", "dumbo-web.mjs");
  const copyRoot = yield* fs.realPath(temp);
  if (
    (yield* fs.realPath(service)) !== path.join(copyRoot, "dumbo-web", "lib", "service.mjs") ||
    (yield* fs.realPath(copyEntry)) !== path.join(copyRoot, "dumbo-web", "bin", "dumbo-web.mjs")
  ) {
    return yield* Effect.fail("Unsupported dumbo-web copy layout");
  }
  const source = yield* fs.readFileString(service);
  const start = source.indexOf(messageStart);
  const endMatch = start >= 0 ? /\r?\n\}/u.exec(source.slice(start)) : null;
  const end = endMatch ? start + endMatch.index : -1;
  const normalizeSource = start >= 0 && end > start ? source.slice(start, end) : "";
  const bodyOffset = normalizeSource.indexOf(messageBody);
  if (
    start < 0 ||
    end < 0 ||
    bodyOffset < 0 ||
    source.lastIndexOf(messageStart) !== start ||
    normalizeSource.lastIndexOf(messageBody) !== bodyOffset ||
    /^\s*extension\s*:/mu.test(normalizeSource)
  ) {
    return yield* Effect.fail("Unsupported dumbo-web message format");
  }
  yield* fs.writeFileString(path.join(temp, "package.json"), manifest);
  const patchedNormalize = normalizeSource
    .replace(
      messageStart,
      `${messageStart}
  let cardUrl;
  if (message.type === 17 && message.body?.type === 12 && message.extension) {
    try {
      const url = JSON.parse(message.extension)?.businessInfo?.url;
      if (typeof url === "string" && /^https?:\\/\\//i.test(url)) cardUrl = url;
    } catch {}
  }`,
    )
    .replace(
      messageBody,
      `${messageBody}
    ...(cardUrl ? { extension: { businessInfo: { url: cardUrl } } } : {}),`,
    );
  yield* fs.writeFileString(
    service,
    `${source.slice(0, start)}${patchedNormalize}${source.slice(end)}`,
  );
  return copyEntry;
});
