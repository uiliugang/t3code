import { afterEach, beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";

import { ATTACHMENT_TRANSFER_CHUNK_BYTES } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

const mocks = vi.hoisted(() => ({
  directories: new Set<string>(),
  deleted: vi.fn(),
  download: vi.fn(),
  copy: vi.fn(),
  write: vi.fn(),
  close: vi.fn(),
  share: vi.fn(),
  shareFromSource: vi.fn(),
  available: vi.fn(),
  open: vi.fn(),
  uuid: vi.fn(),
}));

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;

    constructor(...parts: Array<string | Directory>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }

    get name(): string {
      return this.uri.split("/").at(-1)!;
    }

    get exists(): boolean {
      return mocks.directories.has(this.uri);
    }

    create(): void {
      mocks.directories.add(this.uri);
    }

    list(): Directory[] {
      const prefix = `${this.uri}/`;
      return [...mocks.directories]
        .filter((uri) => uri.startsWith(prefix) && !uri.slice(prefix.length).includes("/"))
        .map((uri) => new Directory(uri));
    }

    delete(): void {
      mocks.deleted(this.uri);
      mocks.directories.delete(this.uri);
    }
  }

  class File {
    static downloadFileAsync = mocks.download;
    readonly uri: string;

    constructor(source: Directory | string, name?: string) {
      this.uri = typeof source === "string" ? source : `${source.uri}/${encodeURIComponent(name!)}`;
    }

    create() {}
    open() {
      return { writeBytes: mocks.write, close: mocks.close };
    }

    async copy(destination: File): Promise<void> {
      await mocks.copy(this.uri, destination.uri);
    }
  }

  return { Directory, File, FileMode: { WriteOnly: "write" }, Paths: { cache: "file:///cache" } };
});

vi.mock("expo", () => ({ requireNativeModule: () => ({ openFile: mocks.open }) }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

vi.mock("expo-sharing", () => ({
  isAvailableAsync: mocks.available,
  shareAsync: mocks.share,
}));

vi.mock("./uuid", () => ({ uuidv4: mocks.uuid }));
vi.mock("./shareFileFromSource", () => ({ shareFileFromSource: mocks.shareFromSource }));

import {
  downloadAndShareAttachment,
  downloadNoiseFile,
  downloadAttachmentForPreview,
  shareLocalAttachment,
} from "./attachmentDownload";
import { isForegroundHandoffActive } from "./foreground-handoff";

const NOW = 1_787_990_400_000;
const input = {
  url: "https://chosen-environment.example/api/assets/signed-token/report.pdf",
  attachment: { name: "report.pdf", mimeType: "application/pdf" },
};

beforeEach(() => {
  mocks.open.mockReset();
  mocks.open.mockResolvedValue(undefined);
  mocks.directories.clear();
  mocks.deleted.mockReset();
  mocks.download.mockReset();
  mocks.copy.mockReset();
  mocks.write.mockReset().mockResolvedValue(undefined);
  mocks.close.mockReset();
  mocks.share.mockReset();
  mocks.shareFromSource.mockReset();
  mocks.available.mockReset();
  mocks.uuid.mockReset();
  mocks.download.mockImplementation(async (_url: string, file: { uri: string }) => file);
  mocks.copy.mockResolvedValue(undefined);
  mocks.share.mockResolvedValue(undefined);
  mocks.shareFromSource.mockResolvedValue(undefined);
  mocks.available.mockResolvedValue(true);
  let sequence = 0;
  mocks.uuid.mockImplementation(
    () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
  );
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
  expect(isForegroundHandoffActive()).toBe(false);
});

describe("Noise attachment downloads", () => {
  const fullChunk = new Uint8Array(ATTACHMENT_TRANSFER_CHUNK_BYTES).fill(17);

  it.effect(
    "writes chunks in order, shares a local copy, and removes the private file on release",
    () =>
      Effect.gen(function* () {
        const tail = Uint8Array.of(201, 255);
        const readChunk = vi.fn(({ offset }: { offset: number }) =>
          Effect.succeed({
            totalBytes: fullChunk.byteLength + tail.byteLength,
            data: offset === 0 ? fullChunk : tail,
          }),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { uri: url } = yield* downloadNoiseFile("stored-media", (offset) =>
              readChunk({ offset }),
            );
            expect(mocks.write.mock.calls).toEqual([[fullChunk], [tail]]);
            expect(mocks.close).toHaveBeenCalledOnce();
            expect(mocks.deleted).not.toHaveBeenCalled();
            yield* Effect.promise(() =>
              downloadAndShareAttachment({ ...input, url, signal: new AbortController().signal }),
            );
            expect(mocks.copy).toHaveBeenCalledWith(url, expect.stringMatching(/report\.pdf$/));
            expect(mocks.download).not.toHaveBeenCalled();
          }),
        );
        expect(mocks.deleted).toHaveBeenCalledOnce();
        expect(readChunk.mock.calls.map(([request]) => request.offset)).toEqual([
          0,
          fullChunk.byteLength,
        ]);
      }),
  );

  it.effect.each(["short", "changed", "replaced", "aborted"])(
    "discards partial bytes when the next chunk is %s",
    (reason) =>
      Effect.gen(function* () {
        const readChunk = vi.fn(({ offset }: { offset: number }) => {
          const expected = fullChunk.byteLength + 2;
          if (offset === 0)
            return Effect.succeed({ totalBytes: expected, data: fullChunk, revision: "v1" });
          if (reason === "aborted") {
            return Effect.interrupt;
          }
          return Effect.succeed({
            totalBytes: reason === "changed" ? expected + 1 : expected,
            data: new Uint8Array(reason === "replaced" ? 2 : 1),
            revision: reason === "replaced" ? "v2" : "v1",
          });
        });
        const result = yield* Effect.exit(
          Effect.scoped(
            downloadNoiseFile("/repo/media.bin", (offset) => readChunk({ offset }), "v1"),
          ),
        );
        expect(Exit.isFailure(result)).toBe(true);
        expect(Exit.hasInterrupts(result)).toBe(reason === "aborted");
        expect(mocks.write).toHaveBeenCalledOnce();
        expect(mocks.close).toHaveBeenCalledOnce();
        expect(mocks.deleted).toHaveBeenCalledOnce();
        expect(mocks.download).not.toHaveBeenCalled();
      }),
  );
});

describe("downloadAndShareAttachment", () => {
  it("downloads the chosen environment's signed URL and shares the local file", async () => {
    const controller = new AbortController();
    await downloadAndShareAttachment({ ...input, signal: controller.signal });

    expect(mocks.download).toHaveBeenCalledWith(
      input.url,
      expect.objectContaining({ uri: expect.stringMatching(/\/report\.pdf$/) }),
      { signal: controller.signal },
    );
    expect(mocks.share).toHaveBeenCalledWith(
      expect.stringMatching(/^file:\/\/\/cache\/.+\/report\.pdf$/),
      {
        mimeType: "application/pdf",
        dialogTitle: "report.pdf",
      },
    );
    expect(mocks.deleted).not.toHaveBeenCalled();
  });

  it.each([
    ["../../résumé.pdf", "application/pdf", "résumé.pdf"],
    ["Generated clip", "video/mp4", "Generated clip.mp4"],
  ])("uses a safe basename for %j (%s)", async (name, mimeType, expected) => {
    await downloadAndShareAttachment({
      ...input,
      attachment: { name, mimeType },
      signal: new AbortController().signal,
    });
    const file = mocks.download.mock.calls[0]![1] as { uri: string };
    expect(decodeURIComponent(file.uri.split("/").at(-1)!)).toBe(expected);
  });
});

describe("attachment preview files", () => {
  it("downloads for playback without requiring a share sheet and removes the file on close", async () => {
    mocks.available.mockResolvedValue(false);
    const file = await downloadAttachmentForPreview({
      ...input,
      signal: new AbortController().signal,
    });
    expect(file?.uri.endsWith("/report.pdf")).toBe(true);
    expect(mocks.available).not.toHaveBeenCalled();
    expect(mocks.deleted).not.toHaveBeenCalled();
    file?.dispose();
    file?.dispose();
    expect(mocks.deleted).toHaveBeenCalledTimes(1);
  });

  it("copies a local original before sharing without downloading or deleting the source", async () => {
    const uri = "file:///documents/draft/report.pdf";
    await shareLocalAttachment({
      uri,
      attachment: input.attachment,
      signal: new AbortController().signal,
    });
    expect(mocks.copy).toHaveBeenCalledWith(
      uri,
      expect.stringMatching(/^file:\/\/\/cache\/.+\/report\.pdf$/),
    );
    expect(mocks.share).toHaveBeenCalledWith(mocks.copy.mock.calls[0]![1], expect.any(Object));
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.deleted).not.toHaveBeenCalled();
  });
});
