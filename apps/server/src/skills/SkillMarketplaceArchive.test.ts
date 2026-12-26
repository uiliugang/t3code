import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { SKILL_BLOB_MAX_BYTES, SKILL_BLOB_MAX_FILES } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as SkillMarketplaceArchive from "./SkillMarketplaceArchive.ts";

interface ZipTestEntry {
  readonly name: string;
  readonly data?: Uint8Array | string;
  readonly compress?: boolean;
  readonly externalAttributes?: number;
  readonly overrideUncompressedSize?: number;
  readonly generalPurposeBitFlag?: number;
}

const textEncoder = new TextEncoder();

function buildZipBuffer(entries: ReadonlyArray<ZipTestEntry>): Uint8Array {
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const rawData =
      entry.data === undefined
        ? new Uint8Array(0)
        : typeof entry.data === "string"
          ? textEncoder.encode(entry.data)
          : entry.data;
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? new Uint8Array(NodeZlib.deflateRawSync(rawData)) : rawData;
    const crc = NodeZlib.crc32(rawData) >>> 0;
    const uncompressedSize = entry.overrideUncompressedSize ?? rawData.byteLength;
    const flags = entry.generalPurposeBitFlag ?? 0x0800;
    const externalAttributes =
      entry.externalAttributes ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644) << 16;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.byteLength, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBytes.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix version-made-by
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.byteLength, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBytes.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttributes >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.byteLength + nameBytes.byteLength + payload.byteLength;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
  const eocdr = Buffer.alloc(22);
  eocdr.writeUInt32LE(0x06054b50, 0);
  eocdr.writeUInt16LE(0, 4);
  eocdr.writeUInt16LE(0, 6);
  eocdr.writeUInt16LE(entries.length, 8);
  eocdr.writeUInt16LE(entries.length, 10);
  eocdr.writeUInt32LE(centralSize, 12);
  eocdr.writeUInt32LE(offset, 16);
  eocdr.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocdr]);
}

function makeMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string | undefined>> | undefined,
  ) => { readonly code: number; readonly stdout?: string; readonly stderr?: string },
) {
  return ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) {
      return Effect.die("Unexpected pipeline command");
    }
    const env = command.options.env
      ? Object.fromEntries(
          Object.entries(command.options.env).map(([key, value]) => [
            key,
            value === undefined ? undefined : String(value),
          ]),
        )
      : undefined;
    const outcome = handler(command.command, command.args.map(String), env);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(outcome.code)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(outcome.code),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: outcome.stdout ? Stream.make(textEncoder.encode(outcome.stdout)) : Stream.empty,
        stderr: outcome.stderr ? Stream.make(textEncoder.encode(outcome.stderr)) : Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

it.effect("validates marketplace HTTP URLs and blocks unsafe schemes or control characters", () =>
  Effect.gen(function* () {
    const validHttps = yield* SkillMarketplaceArchive.validateMarketplaceHttpUrl(
      "https://api.skillhub.cn/api/v1/download?slug=alpha",
    );
    expect(validHttps.origin).toBe("https://api.skillhub.cn");

    const rejectedHttp = yield* SkillMarketplaceArchive.validateMarketplaceHttpUrl(
      "http://example.com/manifest.json",
    ).pipe(Effect.result);
    expect(rejectedHttp._tag).toBe("Failure");
    if (rejectedHttp._tag === "Failure") {
      expect(rejectedHttp.failure.reason).toBe("invalid-package");
    }

    const allowedHttp = yield* SkillMarketplaceArchive.validateMarketplaceHttpUrl(
      "http://127.0.0.1:8787/manifest.json",
      { allowHttp: true },
    );
    expect(allowedHttp.protocol).toBe("http:");
    expect(SkillMarketplaceArchive.isLocalLoopbackHttpUrl("http://127.0.0.1:8787/x")).toBe(true);
    expect(SkillMarketplaceArchive.isLocalLoopbackHttpUrl("http://localhost:3000/x")).toBe(true);
    expect(SkillMarketplaceArchive.isLocalLoopbackHttpUrl("http://[::1]:3000/x")).toBe(true);
    expect(SkillMarketplaceArchive.isLocalLoopbackHttpUrl("http://example.com/x")).toBe(false);
    expect(SkillMarketplaceArchive.isLocalLoopbackHttpUrl("https://127.0.0.1/x")).toBe(false);

    for (const badUrl of [
      "",
      "file:///etc/passwd",
      "data:text/plain,hello",
      "javascript:alert(1)",
      "ftp://example.com/skill.zip",
      "-https://example.com/skill.zip",
      "https://example.com/a\u0000b",
      "https://example.com/a\nb",
      "not-a-url",
    ]) {
      const result = yield* SkillMarketplaceArchive.validateMarketplaceHttpUrl(badUrl, {
        allowHttp: true,
      }).pipe(Effect.result);
      expect(result._tag, badUrl).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.reason).toBe("invalid-package");
      }
    }
  }),
);

it.effect("enforces an independent 15s timeout on hung headers and hung response bodies", () =>
  Effect.gen(function* () {
    // 1. Hung headers abort at 15s.
    let headerSignalAborted = false;
    const headerStarted = yield* Deferred.make<void>();
    const hungHeaderFetch: SkillMarketplaceArchive.MarketplaceFetchFn = (_input, init) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          headerSignalAborted = true;
        },
        { once: true },
      );
      Deferred.doneUnsafe(headerStarted, Exit.void);
      return Promise.withResolvers<Response>().promise;
    };

    const headerFiber = yield* SkillMarketplaceArchive.fetchBoundedBytes(
      "https://api.skillhub.cn/api/v1/download?slug=slow",
      { fetch: hungHeaderFetch },
    ).pipe(Effect.result, Effect.forkChild);

    yield* Deferred.await(headerStarted);
    yield* TestClock.adjust(
      Duration.millis(SkillMarketplaceArchive.MARKETPLACE_HTTP_TIMEOUT_MS - 1),
    );
    expect(headerSignalAborted).toBe(false);

    yield* TestClock.adjust(Duration.millis(1));
    const headerOutcome = yield* Fiber.join(headerFiber);
    expect(headerOutcome._tag).toBe("Failure");
    if (headerOutcome._tag === "Failure") {
      expect(headerOutcome.failure.reason).toBe("network");
    }
    expect(headerSignalAborted).toBe(true);

    // 2. Fast headers followed by a hung response body abort and cancel reader at 15s.
    let bodyReaderCancelled = false;
    let bodySignalAborted = false;
    const bodyPullStarted = yield* Deferred.make<void>();
    const slowBodyFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (_input, init) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          bodySignalAborted = true;
        },
        { once: true },
      );
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          Deferred.doneUnsafe(bodyPullStarted, Exit.void);
          return Promise.withResolvers<void>().promise;
        },
        cancel() {
          bodyReaderCancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    };

    const bodyFiber = yield* SkillMarketplaceArchive.fetchBoundedBytes(
      "https://api.skillhub.cn/api/v1/download?slug=slow-body",
      { fetch: slowBodyFetch },
    ).pipe(Effect.result, Effect.forkChild);

    yield* Deferred.await(bodyPullStarted);
    yield* TestClock.adjust(Duration.millis(SkillMarketplaceArchive.MARKETPLACE_HTTP_TIMEOUT_MS));
    const bodyOutcome = yield* Fiber.join(bodyFiber);
    expect(bodyOutcome._tag).toBe("Failure");
    if (bodyOutcome._tag === "Failure") {
      expect(bodyOutcome.failure.reason).toBe("network");
    }
    expect(bodySignalAborted).toBe(true);
    expect(bodyReaderCancelled).toBe(true);

    // 3. Each redirect hop gets an independent 15s window (10s + 10s = 20s succeeds).
    const hop1Done = Promise.withResolvers<Response>();
    const hop2Done = Promise.withResolvers<Response>();
    const hop1Started = yield* Deferred.make<void>();
    const hop2Started = yield* Deferred.make<void>();
    const multiHopFetch: SkillMarketplaceArchive.MarketplaceFetchFn = (input) => {
      const url = String(input);
      if (url.includes("/hop1")) {
        Deferred.doneUnsafe(hop1Started, Exit.void);
        return hop1Done.promise;
      }
      Deferred.doneUnsafe(hop2Started, Exit.void);
      return hop2Done.promise;
    };

    const redirectFiber = yield* SkillMarketplaceArchive.fetchBoundedBytes(
      "https://api.skillhub.cn/hop1",
      { fetch: multiHopFetch },
    ).pipe(Effect.forkChild);

    yield* Deferred.await(hop1Started);
    yield* TestClock.adjust(Duration.seconds(10));
    hop1Done.resolve(
      new Response(null, {
        status: 302,
        headers: { location: "https://cdn.skillhub.cn/hop2" },
      }),
    );

    yield* Deferred.await(hop2Started);
    yield* TestClock.adjust(Duration.seconds(10));
    hop2Done.resolve(new Response("ok-after-20s", { status: 200 }));

    const redirectResponse = yield* Fiber.join(redirectFiber);
    expect(new TextDecoder().decode(redirectResponse.bytes)).toBe("ok-after-20s");
  }),
);

it.effect(
  "strips sensitive headers on cross-host redirect and blocks unsafe or excessive redirects",
  () =>
    Effect.gen(function* () {
      const seenRequests: Array<{
        readonly url: string;
        readonly headers: Record<string, string>;
      }> = [];
      const crossHostFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input, init) => {
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        seenRequests.push({ url: String(input), headers });
        if (seenRequests.length === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: "/same-host-hop" },
          });
        }
        if (seenRequests.length === 2) {
          return new Response(null, {
            status: 307,
            headers: { location: "https://oss.cdn.example/package.zip" },
          });
        }
        return new Response("payload", { status: 200 });
      };

      const result = yield* SkillMarketplaceArchive.fetchBoundedBytes(
        "https://api.skillhub.cn/api/v1/download?slug=alpha",
        {
          headers: {
            Authorization: "Bearer super-secret",
            "X-API-Key": "secret-key",
            Cookie: "session=abc",
            "X-Client": "t3code",
          },
          fetch: crossHostFetch,
        },
      );
      expect(new TextDecoder().decode(result.bytes)).toBe("payload");
      expect(seenRequests).toHaveLength(3);
      // Same-origin hop keeps credentials.
      expect(seenRequests[1]?.headers.authorization).toBe("Bearer super-secret");
      expect(seenRequests[1]?.headers["x-api-key"]).toBe("secret-key");
      // Cross-host hop strips sensitive credentials but keeps harmless headers.
      expect(seenRequests[2]?.headers.authorization).toBeUndefined();
      expect(seenRequests[2]?.headers["x-api-key"]).toBeUndefined();
      expect(seenRequests[2]?.headers.cookie).toBeUndefined();
      expect(seenRequests[2]?.headers["x-client"]).toBe("t3code");

      // Redirect to forbidden protocols or HTTPS -> HTTP downgrade must be rejected before fetching target.
      for (const target of [
        "file:///etc/passwd",
        "data:text/plain,evil",
        "javascript:alert(1)",
        "http://downgrade.example/payload.zip",
      ]) {
        let calls = 0;
        const blocked = yield* SkillMarketplaceArchive.fetchBoundedBytes(
          "https://api.skillhub.cn/start",
          {
            fetch: async () => {
              calls += 1;
              return new Response(null, { status: 302, headers: { location: target } });
            },
          },
        ).pipe(Effect.result);
        expect(blocked._tag, target).toBe("Failure");
        if (blocked._tag === "Failure") {
          expect(blocked.failure.reason).toBe("invalid-package");
        }
        expect(calls).toBe(1);
      }

      // Exceeding MARKETPLACE_MAX_REDIRECTS (5) fails cleanly.
      let hopCount = 0;
      const tooMany = yield* SkillMarketplaceArchive.fetchBoundedBytes(
        "https://api.skillhub.cn/r/0",
        {
          fetch: async () => {
            hopCount += 1;
            return new Response(null, {
              status: 302,
              headers: { location: `https://api.skillhub.cn/r/${hopCount}` },
            });
          },
        },
      ).pipe(Effect.result);
      expect(tooMany._tag).toBe("Failure");
      if (tooMany._tag === "Failure") {
        expect(tooMany.failure.reason).toBe("network");
      }
      expect(hopCount).toBe(SkillMarketplaceArchive.MARKETPLACE_MAX_REDIRECTS + 1);
    }),
);

it.effect("enforces streaming byte limits for JSON and archives and maps HTTP error statuses", () =>
  Effect.gen(function* () {
    // 1. Streaming body exceeding 2 MiB JSON limit with a spoofed tiny Content-Length aborts immediately.
    let jsonCancelled = false;
    let jsonAborted = false;
    let jsonChunksPulled = 0;
    const oversizedJsonFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (_input, init) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          jsonAborted = true;
        },
        { once: true },
      );
      const chunk = new Uint8Array(512 * 1024).fill(0x61);
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            jsonChunksPulled += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            jsonCancelled = true;
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      );
      return new Response(stream, {
        status: 200,
        headers: { "content-length": "10", "content-type": "application/json" },
      });
    };

    const jsonOverflow = yield* SkillMarketplaceArchive.fetchBoundedJson(
      "https://api.skillhub.cn/api/skills",
      { fetch: oversizedJsonFetch },
    ).pipe(Effect.result);
    expect(jsonOverflow._tag).toBe("Failure");
    if (jsonOverflow._tag === "Failure") {
      expect(jsonOverflow.failure.reason).toBe("invalid-package");
    }
    expect(jsonCancelled).toBe(true);
    expect(jsonAborted).toBe(true);
    // 4 chunks = 2 MiB; 5th chunk crosses MARKETPLACE_MAX_JSON_BYTES and aborts immediately.
    expect(jsonChunksPulled).toBe(5);

    // 2. Streaming archive exceeding 25 MiB limit aborts immediately.
    let archiveCancelled = false;
    let archiveChunksPulled = 0;
    const oversizedArchiveFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async () => {
      const chunk = new Uint8Array(1024 * 1024);
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            archiveChunksPulled += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            archiveCancelled = true;
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      );
      return new Response(stream, { status: 200 });
    };

    const archiveOverflow = yield* SkillMarketplaceArchive.fetchBoundedBytes(
      "https://api.skillhub.cn/api/v1/download?slug=huge",
      { fetch: oversizedArchiveFetch },
    ).pipe(Effect.result);
    expect(archiveOverflow._tag).toBe("Failure");
    if (archiveOverflow._tag === "Failure") {
      expect(archiveOverflow.failure.reason).toBe("invalid-package");
    }
    expect(archiveCancelled).toBe(true);
    expect(archiveChunksPulled).toBe(26);

    // 3. Content-Length fast-rejects without reading body.
    let fastRejectPulled = false;
    let fastRejectCancelled = false;
    const fastReject = yield* SkillMarketplaceArchive.fetchBoundedBytes(
      "https://api.skillhub.cn/api/v1/download?slug=declared-huge",
      {
        fetch: async () =>
          new Response(
            new ReadableStream(
              {
                pull(controller) {
                  fastRejectPulled = true;
                  controller.close();
                },
                cancel() {
                  fastRejectCancelled = true;
                },
              },
              new CountQueuingStrategy({ highWaterMark: 0 }),
            ),
            {
              status: 200,
              headers: {
                "content-length": String(SkillMarketplaceArchive.MARKETPLACE_MAX_ARCHIVE_BYTES + 1),
              },
            },
          ),
      },
    ).pipe(Effect.result);
    expect(fastReject._tag).toBe("Failure");
    if (fastReject._tag === "Failure") {
      expect(fastReject.failure.reason).toBe("invalid-package");
    }
    expect(fastRejectPulled).toBe(false);
    expect(fastRejectCancelled).toBe(true);

    // 4. HTTP error status mapping and credential redaction.
    for (const [status, expectedReason] of [
      [401, "authentication"],
      [403, "authentication"],
      [404, "not-found"],
      [503, "network"],
    ] as const) {
      const failed = yield* SkillMarketplaceArchive.fetchBoundedBytes(
        "https://api.skillhub.cn/api/v1/download?token=super-secret-query",
        {
          fetch: async () => new Response("Authorization: Bearer leak-me-not", { status }),
        },
      ).pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
      if (failed._tag === "Failure") {
        expect(failed.failure.reason).toBe(expectedReason);
        expect(failed.failure.diagnostics).toContain(`HTTP ${status}`);
        expect(failed.failure.diagnostics).not.toContain("super-secret-query");
        expect(failed.failure.diagnostics).not.toContain("leak-me-not");
      }
    }
  }),
);

it.effect("extracts flat and single-root ZIP archives safely with expected permissions", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zip-safe-" });

    // Flat archive with macOS junk entries and executable script.
    const flatZip = buildZipBuffer([
      { name: "__MACOSX/", data: "" },
      { name: "__MACOSX/._SKILL.md", data: "mac-resource-fork" },
      { name: ".DS_Store", data: "finder" },
      {
        name: "SKILL.md",
        data: "---\nname: flat-skill\ndescription: Flat package\n---\n",
        compress: true,
      },
      {
        name: "scripts/run.sh",
        data: "#!/bin/sh\necho ok\n",
        compress: true,
        externalAttributes: 0o100755 << 16,
      },
      {
        name: "references/guide.md",
        data: "# Guide\n",
        externalAttributes: 0o100644 << 16,
      },
    ]);
    const flatDest = path.join(tempDir, "flat");
    const flatExtracted = yield* SkillMarketplaceArchive.extractZipArchiveSafe(flatZip, flatDest);
    expect(flatExtracted.rootDir).toBe(yield* fs.realPath(flatDest));
    expect(flatExtracted.fileCount).toBe(3);
    expect(yield* fs.exists(path.join(flatExtracted.rootDir, "__MACOSX"))).toBe(false);
    expect(yield* fs.exists(path.join(flatExtracted.rootDir, ".DS_Store"))).toBe(false);
    expect(yield* fs.readFileString(path.join(flatExtracted.rootDir, "references/guide.md"))).toBe(
      "# Guide\n",
    );
    const scriptStat = yield* fs.stat(path.join(flatExtracted.rootDir, "scripts/run.sh"));
    expect(scriptStat.mode & 0o777).toBe(0o755);
    const docStat = yield* fs.stat(path.join(flatExtracted.rootDir, "references/guide.md"));
    expect(docStat.mode & 0o777).toBe(0o644);

    // Single-root wrapped archive normalizes rootDir to the sole top-level directory.
    const wrappedZip = buildZipBuffer([
      { name: "wrapped-skill/", data: "" },
      {
        name: "wrapped-skill/SKILL.md",
        data: "---\nname: wrapped-skill\ndescription: Wrapped package\n---\n",
        compress: true,
      },
      { name: "wrapped-skill/.DS_Store", data: "ignored" },
      { name: "wrapped-skill/references/note.txt", data: "hello" },
    ]);
    const wrappedDest = path.join(tempDir, "wrapped");
    const wrappedExtracted = yield* SkillMarketplaceArchive.extractZipArchiveSafe(
      wrappedZip,
      wrappedDest,
    );
    expect(wrappedExtracted.rootDir).toBe(
      yield* fs.realPath(path.join(wrappedDest, "wrapped-skill")),
    );
    expect(wrappedExtracted.fileCount).toBe(2);
    expect(
      yield* fs.readFileString(path.join(wrappedExtracted.rootDir, "references/note.txt")),
    ).toBe("hello");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "rejects malicious ZIP entries (zip-slip, absolute, symlink, .git, zip-bomb, >1000 files) and cleans destDir",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zip-malicious-" });

      const cases: ReadonlyArray<{ readonly label: string; readonly zip: Uint8Array }> = [
        {
          label: "zip-slip",
          zip: buildZipBuffer([{ name: "../escape.txt", data: "pwned" }]),
        },
        {
          label: "nested-zip-slip",
          zip: buildZipBuffer([{ name: "ok/../../escape.txt", data: "pwned" }]),
        },
        {
          label: "absolute-path",
          zip: buildZipBuffer([{ name: "/etc/passwd", data: "root" }]),
        },
        {
          label: "backslash-path",
          zip: buildZipBuffer([{ name: "sub\\evil.txt", data: "evil" }]),
        },
        {
          label: "symlink-entry",
          zip: buildZipBuffer([
            {
              name: "link",
              data: "/etc/passwd",
              externalAttributes: 0o120777 << 16,
            },
          ]),
        },
        {
          label: "dot-git-entry",
          zip: buildZipBuffer([{ name: ".git/config", data: "[core]" }]),
        },
        {
          label: "node-modules-entry",
          zip: buildZipBuffer([{ name: "node_modules/pkg/index.js", data: "module.exports = 1" }]),
        },
        {
          label: "fifo-special-entry",
          zip: buildZipBuffer([
            {
              name: "pipe",
              data: "",
              externalAttributes: 0o010644 << 16,
            },
          ]),
        },
        {
          label: "encrypted-entry",
          zip: buildZipBuffer([
            {
              name: "secret.txt",
              data: "ciphertext",
              generalPurposeBitFlag: 0x0801,
            },
          ]),
        },
        {
          label: "windows-drive-slash",
          zip: buildZipBuffer([{ name: "C:/evil.txt", data: "evil" }]),
        },
        {
          label: "windows-drive-relative",
          zip: buildZipBuffer([{ name: "C:evil.txt", data: "evil" }]),
        },
        {
          label: "nul-byte-name",
          zip: buildZipBuffer([{ name: "good\u0000.txt", data: "evil" }]),
        },
        {
          label: "file-case-collision",
          zip: buildZipBuffer([
            { name: "readme.md", data: "a" },
            { name: "README.md", data: "b" },
          ]),
        },
        {
          label: "dir-then-file-case-collision",
          zip: buildZipBuffer([
            { name: "sub/a.txt", data: "a" },
            { name: "SUB", data: "b" },
          ]),
        },
        {
          label: "file-then-dir-case-collision",
          zip: buildZipBuffer([
            { name: "SUB", data: "a" },
            { name: "sub/a.txt", data: "b" },
          ]),
        },
        {
          label: "explicit-dir-then-file-case-collision",
          zip: buildZipBuffer([
            { name: "sub/", data: "" },
            { name: "SUB", data: "a" },
          ]),
        },
        {
          label: "file-then-explicit-dir-case-collision",
          zip: buildZipBuffer([
            { name: "SUB", data: "a" },
            { name: "sub/", data: "" },
          ]),
        },
        {
          label: "dir-case-collision",
          zip: buildZipBuffer([
            { name: "sub/a.txt", data: "a" },
            { name: "SUB/b.txt", data: "b" },
          ]),
        },
        {
          // Two 13 MiB zero-filled deflated files compress to ~26 KiB but stream 26 MiB > 25 MiB limit.
          label: "streaming-zip-bomb",
          zip: buildZipBuffer([
            { name: "part1.bin", data: new Uint8Array(13 * 1024 * 1024), compress: true },
            { name: "part2.bin", data: new Uint8Array(13 * 1024 * 1024), compress: true },
          ]),
        },
        {
          // Header lies about uncompressedSize (claims 10 bytes, actually deflates 64 KiB).
          label: "spoofed-uncompressed-size",
          zip: buildZipBuffer([
            {
              name: "spoofed.bin",
              data: new Uint8Array(64 * 1024),
              compress: true,
              overrideUncompressedSize: 10,
            },
          ]),
        },
        {
          label: "too-many-files",
          zip: buildZipBuffer(
            Array.from({ length: SKILL_BLOB_MAX_FILES + 1 }, (_, index) => ({
              name: `files/f-${index}.txt`,
              data: "x",
            })),
          ),
        },
      ];

      for (const testCase of cases) {
        const dest = path.join(tempDir, testCase.label);
        const result = yield* SkillMarketplaceArchive.extractZipArchiveSafe(
          testCase.zip,
          dest,
        ).pipe(Effect.result);
        expect(result._tag, testCase.label).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.reason, testCase.label).toBe("invalid-package");
        }
        expect(yield* fs.exists(dest), `${testCase.label} dest cleaned`).toBe(false);
      }

      // Sanity check: the streaming bomb compressed archive itself is tiny (well under 25 MiB).
      const bombArchive = cases.find((entry) => entry.label === "streaming-zip-bomb")!.zip;
      expect(bombArchive.byteLength).toBeLessThan(100 * 1024);
      expect(13 * 1024 * 1024 * 2).toBeGreaterThan(SKILL_BLOB_MAX_BYTES);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("validates git URLs and passes strict safe flags during shallow clone", () =>
  Effect.gen(function* () {
    for (const validUrl of [
      "https://github.com/org/skills.git",
      "http://git.internal.local/team/skills",
      "ssh://git@github.com/org/skills.git",
      "git@github.com:org/skills.git",
      "git@gitlab.example.com:group/subgroup/skills.git",
    ]) {
      expect(yield* SkillMarketplaceArchive.validateGitCloneUrl(validUrl)).toBe(validUrl);
    }

    for (const badUrl of [
      "",
      "-oProxyCommand=id",
      "--upload-pack=evil",
      "file:///tmp/local-repo",
      "ext::sh -c id",
      "git@github.com:ext::sh",
      "git@-evil.com:org/repo.git",
      "git@github.com:../escape.git",
      "ssh://-oProxyCommand=id@host/repo.git",
      "ssh://%2doProxyCommand=id@host/repo.git",
      "ssh://user%0aid@host/repo.git",
      "ssh://user%20name@host/repo.git",
      "ssh://%ZZ@host/repo.git",
      "ssh://%2dhost/repo.git",
      "https://github.com/org/repo --config core.sshCommand=evil",
      "https://github.com/org/repo\u0000",
    ]) {
      const result = yield* SkillMarketplaceArchive.validateGitCloneUrl(badUrl).pipe(Effect.result);
      expect(result._tag, badUrl).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.reason).toBe("invalid-package");
      }
    }

    const recorded: Array<{
      readonly args: ReadonlyArray<string>;
      readonly prompt: string | undefined;
    }> = [];
    const spawner = makeMockSpawner((_cmd, args, env) => {
      recorded.push({ args, prompt: env?.GIT_TERMINAL_PROMPT });
      return { code: 0 };
    });

    yield* SkillMarketplaceArchive.cloneGitRepositorySafe({
      url: "https://github.com/org/skills.git",
      destination: "/tmp/t3-clone-dest",
      ref: "v1.2.3",
      spawner,
      environment: {},
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.prompt).toBe("0");
    expect(recorded[0]?.args).toEqual([
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "protocol.file.allow=never",
      "-c",
      "protocol.ext.allow=never",
      "clone",
      "--depth",
      "1",
      "--no-recurse-submodules",
      "--single-branch",
      "--branch",
      "v1.2.3",
      "--",
      "https://github.com/org/skills.git",
      "/tmp/t3-clone-dest",
    ]);

    // Leading '-' and explicit blank refs are rejected without spawning git.
    for (const invalidRef of ["--upload-pack=evil", "", "   ", "\t\n"]) {
      const badRef = yield* SkillMarketplaceArchive.cloneGitRepositorySafe({
        url: "https://github.com/org/skills.git",
        destination: "/tmp/t3-clone-dest",
        ref: invalidRef,
        spawner,
        environment: {},
      }).pipe(Effect.result);
      expect(badRef._tag, JSON.stringify(invalidRef)).toBe("Failure");
      if (badRef._tag === "Failure") {
        expect(badRef.failure.reason, JSON.stringify(invalidRef)).toBe("invalid-package");
      }
    }
    expect(recorded).toHaveLength(1);

    // Maps git stderr to structured SkillFailureReason.
    for (const [stderr, expectedReason] of [
      ["fatal: Authentication failed for 'https://github.com/org/private.git'", "authentication"],
      ["fatal: repository 'https://github.com/org/missing.git/' not found", "not-found"],
      [
        "fatal: unable to access 'https://github.com/org/skills.git/': Could not resolve host",
        "network",
      ],
      ["fatal: unknown git error", "installer-failed"],
    ] as const) {
      const failSpawner = makeMockSpawner(() => ({ code: 128, stderr }));
      const failed = yield* SkillMarketplaceArchive.cloneGitRepositorySafe({
        url: "https://github.com/org/skills.git",
        destination: "/tmp/t3-clone-dest",
        spawner: failSpawner,
        environment: {},
      }).pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
      if (failed._tag === "Failure") {
        expect(failed.failure.reason).toBe(expectedReason);
      }
    }
  }),
);

it.effect("parses Claude marketplace.json sources and skips traversal or unsafe entries", () =>
  Effect.gen(function* () {
    const manifest = yield* SkillMarketplaceArchive.parseClaudeMarketplaceManifest(
      {
        name: "acme-marketplace",
        owner: { name: "Acme Corp" },
        plugins: [
          {
            name: "local-relative",
            description: "Relative plugin",
            version: "1.0.0",
            author: { name: "Alice" },
            category: "dev",
            tags: ["review", "git"],
            source: "./plugins/local-relative",
          },
          {
            name: "gh-skill",
            description: "GitHub source",
            author: "Bob",
            keywords: ["ci"],
            source: {
              source: "github",
              repo: "acme/skills-pack",
              ref: "main",
              path: "./skills/gh-skill",
            },
          },
          {
            name: "zip-skill",
            description: "Archive source",
            source: {
              source: "url",
              url: "https://cdn.acme.example/skills/zip-skill.zip",
            },
          },
          {
            name: "git-url-skill",
            description: "Direct HTTPS git URL",
            source: "https://git.acme.example/team/git-url-skill.git",
          },
          // Malicious / invalid entries that must be safely skipped.
          {
            name: "escape-relative",
            description: "Traversal",
            source: "../outside",
          },
          {
            name: "escape-dot-slash",
            description: "Nested traversal",
            source: "./plugins/../../secret",
          },
          {
            name: "file-scheme",
            description: "File URL",
            source: { source: "url", url: "file:///etc/passwd" },
          },
          {
            name: "bad-github-repo",
            description: "Invalid repo",
            source: { source: "github", repo: "../evil/repo" },
          },
          {
            name: "bad-ref",
            description: "Flag injection ref",
            source: { source: "github", repo: "acme/ok", ref: "--upload-pack=id" },
          },
          {
            name: "../bad-name",
            description: "Traversal name",
            source: "./plugins/ok",
          },
          {
            name: "remote-http-zip-string",
            description: "Remote plaintext HTTP ZIP",
            source: "http://cdn.acme.example/skills/evil.zip",
          },
          {
            name: "remote-http-zip-obj",
            description: "Remote plaintext HTTP ZIP object",
            source: { source: "url", url: "http://cdn.acme.example/skills/evil.zip" },
          },
          {
            name: "https-downgrade-loopback-zip",
            description: "HTTPS manifest must not downgrade to HTTP loopback ZIP",
            source: { source: "url", url: "http://127.0.0.1:8787/skills/downgrade.zip" },
          },
        ],
        skills: [
          {
            name: "compat-skill",
            description: "From skills array",
            source: "skills/compat-skill",
          },
        ],
      },
      "https://acme.example/.claude-plugin/marketplace.json",
    );

    expect(manifest.name).toBe("acme-marketplace");
    expect(manifest.owner).toBe("Acme Corp");
    expect(manifest.skippedCount).toBe(9);
    expect(manifest.entries).toEqual([
      {
        name: "local-relative",
        description: "Relative plugin",
        version: "1.0.0",
        author: "Alice",
        category: "dev",
        tags: ["review", "git"],
        source: { kind: "relative", path: "plugins/local-relative" },
      },
      {
        name: "gh-skill",
        description: "GitHub source",
        author: "Bob",
        tags: ["ci"],
        source: {
          kind: "git",
          url: "https://github.com/acme/skills-pack.git",
          ref: "main",
          path: "skills/gh-skill",
        },
      },
      {
        name: "zip-skill",
        description: "Archive source",
        source: {
          kind: "archive",
          url: "https://cdn.acme.example/skills/zip-skill.zip",
        },
      },
      {
        name: "git-url-skill",
        description: "Direct HTTPS git URL",
        source: {
          kind: "git",
          url: "https://git.acme.example/team/git-url-skill.git",
        },
      },
      {
        name: "compat-skill",
        description: "From skills array",
        source: { kind: "relative", path: "skills/compat-skill" },
      },
    ]);

    for (const invalidRaw of [null, "string", 42, [], { name: "missing-arrays" }]) {
      const failed = yield* SkillMarketplaceArchive.parseClaudeMarketplaceManifest(
        invalidRaw,
        "https://acme.example/marketplace.json",
      ).pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
      if (failed._tag === "Failure") {
        expect(failed.failure.reason).toBe("invalid-package");
      }
    }

    // A local loopback HTTP manifest allows local loopback HTTP ZIPs, but still blocks remote HTTP ZIPs.
    const loopbackManifest = yield* SkillMarketplaceArchive.parseClaudeMarketplaceManifest(
      {
        plugins: [
          {
            name: "local-zip-obj",
            source: { source: "url", url: "http://127.0.0.1:8787/local-a.zip" },
          },
          {
            name: "local-zip-str",
            source: "http://localhost:8787/local-b.zip",
          },
          {
            name: "remote-http-zip",
            source: { source: "url", url: "http://evil.example/remote.zip" },
          },
          {
            name: "remote-http-zip-str",
            source: "http://evil.example/remote-str.zip",
          },
        ],
      },
      "http://127.0.0.1:8787/marketplace.json",
    );
    expect(loopbackManifest.skippedCount).toBe(2);
    expect(loopbackManifest.entries).toEqual([
      {
        name: "local-zip-obj",
        description: "",
        source: { kind: "archive", url: "http://127.0.0.1:8787/local-a.zip" },
      },
      {
        name: "local-zip-str",
        description: "",
        source: { kind: "archive", url: "http://localhost:8787/local-b.zip" },
      },
    ]);
  }),
);
