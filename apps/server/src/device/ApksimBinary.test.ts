import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  discoverWorkspaceApks,
  isApksimHostSupported,
  isMacOsSandboxBlockedApkPath,
  resolveApksimBinary,
  runApksimCompat,
} from "./ApksimBinary.ts";

function makeProcessOutput(
  overrides: Partial<ProcessRunner.ProcessRunOutput> = {},
): ProcessRunner.ProcessRunOutput {
  return {
    stdout: "",
    stderr: "",
    code: ChildProcessSpawner.ExitCode(0),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
    ...overrides,
  };
}

function makeFileInfo(type: FileSystem.File.Type): FileSystem.File.Info {
  return {
    type,
    mtime: Option.none(),
    atime: Option.none(),
    birthtime: Option.none(),
    dev: 0n,
    ino: Option.none(),
    mode: 0o755,
    nlink: Option.none(),
    uid: Option.none(),
    gid: Option.none(),
    rdev: Option.none(),
    size: ByteSize.bytes(0),
    blksize: Option.none(),
    blocks: Option.none(),
  };
}

function makeFakeFs(entries: Readonly<Record<string, FileSystem.File.Type>>) {
  return FileSystem.makeNoop({
    stat: (filePath) => {
      const type = entries[filePath];
      if (type === undefined) {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "stat",
            pathOrDescriptor: filePath,
          }),
        );
      }
      return Effect.succeed(makeFileInfo(type));
    },
  });
}

describe("isApksimHostSupported", () => {
  it("accepts Apple Silicon macOS and Linux arm64/x64", () => {
    expect(isApksimHostSupported("darwin", "arm64")).toEqual({ supported: true });
    expect(isApksimHostSupported("linux", "arm64")).toEqual({ supported: true });
    expect(isApksimHostSupported("linux", "x64")).toEqual({ supported: true });
  });

  it("rejects Intel macOS, Windows, and unsupported Linux architectures", () => {
    const intelMac = isApksimHostSupported("darwin", "x64");
    expect(intelMac.supported).toBe(false);
    if (!intelMac.supported) {
      expect(intelMac.reason).toContain("Apple Silicon macOS");
      expect(intelMac.reason).toContain("Linux");
    }

    const windows = isApksimHostSupported("win32", "x64");
    expect(windows.supported).toBe(false);

    const linuxIa32 = isApksimHostSupported("linux", "ia32");
    expect(linuxIa32.supported).toBe(false);
  });
});

describe("resolveApksimBinary", () => {
  it.effect("rejects unsupported host platform or architecture without spawning", () =>
    Effect.gen(function* () {
      let spawned = 0;
      const result = yield* resolveApksimBinary("").pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provideService(FileSystem.FileSystem, makeFakeFs({})),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () => {
            spawned += 1;
            return Effect.succeed(makeProcessOutput());
          },
        }),
        Effect.provide(Path.layer),
      );
      expect(result.binary).toBeNull();
      expect(result.reason).toContain("Apple Silicon macOS");
      expect(spawned).toBe(0);
    }),
  );

  it.effect("resolves an explicit configuredPath and parses version past notice lines", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-bin-" });
      const binaryPath = path.join(tempDir, "apksim");
      yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
      yield* fs.chmod(binaryPath, 0o755);

      const calls: Array<ProcessRunner.ProcessRunInput> = [];
      const result = yield* resolveApksimBinary(`  ${binaryPath}  `).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            calls.push(input);
            return Effect.succeed(
              makeProcessOutput({
                stdout:
                  "[apksim] moved its files to ~/Library/Application Support/apksim\napksim 0.102.0-beta.1\n",
              }),
            );
          },
        }),
      );

      expect(result).toEqual({
        binary: { executablePath: binaryPath, version: "0.102.0-beta.1" },
        reason: null,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.command).toBe(binaryPath);
      expect(calls[0]?.args).toEqual(["--version"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("accepts symlinked executables and skips non-executable 0o644 files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-perm-" });
      const firstDir = path.join(tempDir, "first");
      const secondDir = path.join(tempDir, "second");
      const targetDir = path.join(tempDir, "real");
      yield* fs.makeDirectory(firstDir, { recursive: true });
      yield* fs.makeDirectory(secondDir, { recursive: true });
      yield* fs.makeDirectory(targetDir, { recursive: true });

      const nonExec = path.join(firstDir, "apksim");
      yield* fs.writeFileString(nonExec, "#!/bin/sh\n");
      yield* fs.chmod(nonExec, 0o644);

      const realBin = path.join(targetDir, "apksim-real");
      yield* fs.writeFileString(realBin, "#!/bin/sh\n");
      yield* fs.chmod(realBin, 0o755);

      const linkedBin = path.join(secondDir, "apksim");
      yield* fs.symlink(realBin, linkedBin);

      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: () => Effect.succeed(makeProcessOutput({ stdout: "apksim 0.102.0\n" })),
      };

      const rejected = yield* resolveApksimBinary(nonExec).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
      );
      expect(rejected.binary).toBeNull();

      const resolved = yield* resolveApksimBinary("").pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, { PATH: `${firstDir}:${secondDir}` }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
      );
      expect(resolved).toEqual({
        binary: { executablePath: linkedBin, version: "0.102.0" },
        reason: null,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("checks only configuredPath when set and rejects missing paths or directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-configured-" });
      const pathBinDir = path.join(tempDir, "bin");
      yield* fs.makeDirectory(pathBinDir, { recursive: true });
      const pathBin = path.join(pathBinDir, "apksim");
      yield* fs.writeFileString(pathBin, "#!/bin/sh\n");
      yield* fs.chmod(pathBin, 0o755);

      const missingPath = path.join(tempDir, "missing-apksim");
      let spawned = 0;
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: () => {
          spawned += 1;
          return Effect.succeed(makeProcessOutput({ stdout: "apksim 0.102.0\n" }));
        },
      };

      const missingResult = yield* resolveApksimBinary(missingPath).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, { PATH: pathBinDir }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
      );
      expect(missingResult).toEqual({
        binary: null,
        reason: `apksim binary was not found at ${missingPath}.`,
      });

      const dirResult = yield* resolveApksimBinary(tempDir).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, { PATH: pathBinDir }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
      );
      expect(dirResult).toEqual({
        binary: null,
        reason: `apksim binary was not found at ${tempDir}.`,
      });
      expect(spawned).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("prefers PATH over standard locations and falls back across standard locations", () =>
    Effect.gen(function* () {
      const home = "/Users/tester";
      const pathBin = "/custom/path/bin/apksim";
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: () => Effect.succeed(makeProcessOutput({ stderr: "apksim 0.99.1\n" })),
      };

      const fromPath = yield* resolveApksimBinary("").pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {
          PATH: "/empty/dir:/custom/path/bin",
          HOME: home,
        }),
        Effect.provideService(
          FileSystem.FileSystem,
          makeFakeFs({
            [pathBin]: "File",
            "/opt/homebrew/bin/apksim": "File",
          }),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provide(Path.layer),
      );
      expect(fromPath).toEqual({
        binary: { executablePath: pathBin, version: "0.99.1" },
        reason: null,
      });

      const fromHomebrew = yield* resolveApksimBinary("").pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, { PATH: "/empty/dir", HOME: home }),
        Effect.provideService(
          FileSystem.FileSystem,
          makeFakeFs({
            "/opt/homebrew/bin/apksim": "File",
            "/usr/local/bin/apksim": "File",
          }),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provide(Path.layer),
      );
      expect(fromHomebrew.binary?.executablePath).toBe("/opt/homebrew/bin/apksim");

      const fromUsrLocal = yield* resolveApksimBinary("").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, { PATH: "", HOME: home }),
        Effect.provideService(
          FileSystem.FileSystem,
          makeFakeFs({
            "/usr/local/bin/apksim": "File",
            [`${home}/.local/bin/apksim`]: "File",
          }),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provide(Path.layer),
      );
      expect(fromUsrLocal.binary?.executablePath).toBe("/usr/local/bin/apksim");

      const fromLocalBin = yield* resolveApksimBinary("").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.Environment, { PATH: "", HOME: home }),
        Effect.provideService(
          FileSystem.FileSystem,
          makeFakeFs({ [`${home}/.local/bin/apksim`]: "File" }),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provide(Path.layer),
      );
      expect(fromLocalBin.binary?.executablePath).toBe(`${home}/.local/bin/apksim`);
    }),
  );

  it.effect("returns installation guidance when apksim is not found anywhere", () =>
    Effect.gen(function* () {
      const result = yield* resolveApksimBinary("   ").pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {
          PATH: "/no/such/bin",
          HOME: "/Users/none",
        }),
        Effect.provideService(FileSystem.FileSystem, makeFakeFs({})),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () => Effect.die("should not probe version when binary is missing"),
        }),
        Effect.provide(Path.layer),
      );

      expect(result).toEqual({
        binary: null,
        reason:
          "apksim was not found. Install it with `brew install aglose/apksim/apksim` or set a custom binary path in Settings.",
      });
    }),
  );

  it.effect("returns binary with null version when version probe times out or fails", () =>
    Effect.gen(function* () {
      const target = "/opt/homebrew/bin/apksim";
      const fakeFs = makeFakeFs({ [target]: "File" });

      const timedOut = yield* resolveApksimBinary(target).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(FileSystem.FileSystem, fakeFs),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () => Effect.succeed(makeProcessOutput({ timedOut: true, code: null })),
        }),
        Effect.provide(Path.layer),
      );
      expect(timedOut).toEqual({
        binary: { executablePath: target, version: null },
        reason: null,
      });

      const spawnFailed = yield* resolveApksimBinary(target).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(FileSystem.FileSystem, fakeFs),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.fail(
              new ProcessRunner.ProcessSpawnError({
                command: target,
                argumentCount: 1,
                cause: new Error("EACCES"),
              }),
            ),
        }),
        Effect.provide(Path.layer),
      );
      expect(spawnFailed).toEqual({
        binary: { executablePath: target, version: null },
        reason: null,
      });
    }),
  );
});

describe("isMacOsSandboxBlockedApkPath", () => {
  it("detects macOS sandbox-blocked APK paths", () => {
    const home = "/Users/alice";

    expect(isMacOsSandboxBlockedApkPath("/Users/alice/Documents", home, "darwin")).toBe(true);
    expect(isMacOsSandboxBlockedApkPath("/Users/alice/Documents/app.apk", home, "darwin")).toBe(
      true,
    );
    expect(
      isMacOsSandboxBlockedApkPath("/Users/alice/Desktop/builds/app.apk", home, "darwin"),
    ).toBe(true);
    expect(isMacOsSandboxBlockedApkPath("/Users/alice/.config/t3/app.apk", home, "darwin")).toBe(
      true,
    );
    expect(isMacOsSandboxBlockedApkPath("~/Documents/app.apk", home, "darwin")).toBe(true);
    expect(isMacOsSandboxBlockedApkPath("~/documents/app.apk", home, "darwin")).toBe(true);
    expect(isMacOsSandboxBlockedApkPath("/users/alice/Desktop/app.apk", home, "darwin")).toBe(true);
    expect(isMacOsSandboxBlockedApkPath("/Users/alice/.ssh/app.apk", home, "darwin")).toBe(true);
    expect(
      isMacOsSandboxBlockedApkPath(
        "/Users/alice/Downloads/../Documents//./app.apk",
        `${home}/`,
        "darwin",
      ),
    ).toBe(true);

    expect(
      isMacOsSandboxBlockedApkPath("/Users/alice/Documents/../Downloads/app.apk", home, "darwin"),
    ).toBe(false);
    expect(isMacOsSandboxBlockedApkPath("/Users/alice/Documents2/app.apk", home, "darwin")).toBe(
      false,
    );
    expect(
      isMacOsSandboxBlockedApkPath("/Users/alice/.config-backup/app.apk", home, "darwin"),
    ).toBe(false);
    expect(isMacOsSandboxBlockedApkPath("/Users/alice/Downloads/app.apk", home, "darwin")).toBe(
      false,
    );
    expect(isMacOsSandboxBlockedApkPath("/Users/bob/Documents/app.apk", home, "darwin")).toBe(
      false,
    );

    expect(isMacOsSandboxBlockedApkPath("/Users/alice/Documents/app.apk", home, "linux")).toBe(
      false,
    );
    expect(isMacOsSandboxBlockedApkPath("/Users/alice/Desktop/app.apk", home, "win32")).toBe(false);
  });
});

describe("runApksimCompat", () => {
  it.effect("summarizes actionable JSON findings and ignores supported entries", () =>
    Effect.gen(function* () {
      const calls: Array<ProcessRunner.ProcessRunInput> = [];
      const payload = JSON.stringify({
        package: "com.example.app",
        hostAbi: "arm64-v8a",
        abis: ["armeabi-v7a"],
        findings: [
          {
            status: "likely blocker",
            check: "abi",
            message:
              "No arm64-v8a libraries. Use a universal APK or include the matching ABI split.",
          },
          {
            status: "likely blocker",
            check: "dependencies",
            message: "libfoo.so cannot load without libbar.so for arm64-v8a.",
          },
          {
            status: "partial",
            check: "imports",
            message: "libfoo.so: calls to 2 unresolved imports may fail.",
          },
          {
            status: "supported",
            check: "dex",
            message: "Read type and method tables in 2 DEX files.",
          },
        ],
      });

      const summary = yield* runApksimCompat("/opt/homebrew/bin/apksim", "/tmp/app.apk").pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            calls.push(input);
            return Effect.succeed(
              makeProcessOutput({
                stdout: `[apksim] moved its files...\n${payload}\n`,
              }),
            );
          },
        }),
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]?.args).toEqual(["compat", "--json", "--", "/tmp/app.apk"]);
      expect(summary).not.toBeNull();
      expect(summary).toContain("No arm64-v8a libraries");
      expect(summary).toContain("libbar.so");
      expect(summary).toContain("unresolved imports");
      expect(summary).not.toContain("Read type and method tables");
    }),
  );

  it.effect("returns null when JSON compat report has no actionable issues", () =>
    Effect.gen(function* () {
      const summary = yield* runApksimCompat("/opt/homebrew/bin/apksim", "/tmp/ok.apk").pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.succeed(
              makeProcessOutput({
                stdout: JSON.stringify({
                  package: "com.example.ok",
                  hostAbi: "arm64-v8a",
                  abis: ["arm64-v8a"],
                  findings: [
                    { status: "supported", check: "abi", message: "1 libraries for arm64-v8a." },
                    {
                      status: "supported",
                      check: "pages",
                      message: "All load segments are 16 KB aligned.",
                    },
                  ],
                }),
              }),
            ),
        }),
      );

      expect(summary).toBeNull();
    }),
  );

  it.effect(
    "summarizes simplified incompatibility JSON and falls back to non-JSON diagnostics",
    () =>
      Effect.gen(function* () {
        const fromFlatJson = yield* runApksimCompat("/usr/local/bin/apksim", "/tmp/bad.apk").pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () =>
              Effect.succeed(
                makeProcessOutput({
                  stdout: JSON.stringify({
                    compatible: false,
                    hostAbi: "arm64-v8a",
                    abis: ["x86"],
                    missingLibraries: ["libnative.so", "libcrypto.so"],
                  }),
                }),
              ),
          }),
        );
        expect(fromFlatJson).toContain("ABI mismatch");
        expect(fromFlatJson).toContain("libnative.so");

        const fromPlainText = yield* runApksimCompat(
          "/usr/local/bin/apksim",
          "/tmp/broken.apk",
        ).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () =>
              Effect.succeed(
                makeProcessOutput({
                  code: ChildProcessSpawner.ExitCode(2),
                  stderr: "apksim compat: error: File is not a zip file\n",
                }),
              ),
          }),
        );
        expect(fromPlainText).toBe("apksim compat: error: File is not a zip file");
      }),
  );

  it.effect("bounds output length to 1000 chars and returns null on timeout or spawn failure", () =>
    Effect.gen(function* () {
      const huge = yield* runApksimCompat("/opt/homebrew/bin/apksim", "/tmp/huge.apk").pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.succeed(
              makeProcessOutput({
                stderr: `incompatible: ${"x".repeat(2_000)}`,
              }),
            ),
        }),
      );
      expect(huge).not.toBeNull();
      expect(huge!.length).toBeLessThanOrEqual(1_000);

      const timedOut = yield* runApksimCompat("/opt/homebrew/bin/apksim", "/tmp/slow.apk").pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () => Effect.succeed(makeProcessOutput({ timedOut: true, code: null })),
        }),
      );
      expect(timedOut).toBeNull();

      const spawnFailed = yield* runApksimCompat("/opt/homebrew/bin/apksim", "/tmp/err.apk").pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.fail(
              new ProcessRunner.ProcessSpawnError({
                command: "/opt/homebrew/bin/apksim",
                argumentCount: 3,
                cause: new Error("ENOENT"),
              }),
            ),
        }),
      );
      expect(spawnFailed).toBeNull();
    }),
  );
});

describe("discoverWorkspaceApks", () => {
  it.effect(
    "scans bounded directories, filters extensions/excluded dirs, sorts by mtime, and caps at 20",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-workspace-" });

        const writeApk = (relativePath: string, isoTimestamp: string) =>
          Effect.gen(function* () {
            const fullPath = path.join(root, relativePath);
            yield* fs.makeDirectory(path.dirname(fullPath), { recursive: true });
            yield* fs.writeFileString(fullPath, "apk");
            const mtime = DateTime.toDateUtc(DateTime.makeUnsafe(isoTimestamp));
            yield* fs.utimes(fullPath, mtime, mtime);
            return fullPath;
          });

        const rootApk = yield* writeApk("top-level.APK", "2026-01-01T00:00:10.000Z");
        const gradleApk = yield* writeApk(
          "app/build/outputs/apk/debug/app-debug.apk",
          "2026-01-01T00:00:30.000Z",
        );
        const androidApks = yield* writeApk(
          "android/app/build/outputs/apk/flavor/release/bundle.apks",
          "2026-01-01T00:00:20.000Z",
        );
        const flutterXapk = yield* writeApk(
          "build/app/outputs/flutter-apk/app-release.XAPK",
          "2026-01-01T00:00:20.000Z",
        );
        const mobileDepth4Apkm = yield* writeApk(
          "apps/mobile/android/app/build/outputs/apk/a/b/c/mobile.apkm",
          "2026-01-01T00:00:05.000Z",
        );

        // Should be ignored: non-candidate root subfolder, depth > 4, skipped dirs, wrong extension.
        yield* writeApk("random-subdir/ignored.apk", "2026-01-01T00:01:00.000Z");
        yield* writeApk("app/build/outputs/apk/a/b/c/d/too-deep.apk", "2026-01-01T00:01:00.000Z");
        yield* writeApk(
          "app/build/outputs/apk/node_modules/pkg/ignored.apk",
          "2026-01-01T00:01:00.000Z",
        );
        yield* writeApk("app/build/outputs/apk/.git/ignored.apk", "2026-01-01T00:01:00.000Z");
        yield* writeApk(
          "app/build/outputs/apk/debug/output-metadata.json",
          "2026-01-01T00:01:00.000Z",
        );
        yield* writeApk("app/build/outputs/apk/debug/app.apk.bak", "2026-01-01T00:01:00.000Z");

        const found = yield* discoverWorkspaceApks(root);
        const tieExpected = [androidApks, flutterXapk].toSorted((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        expect(found).toEqual([gradleApk, ...tieExpected, rootApk, mobileDepth4Apkm]);

        // Add 20 more files to verify the 20-entry cap keeps the newest entries.
        const extraNewest = yield* Effect.forEach(
          Array.from({ length: 20 }, (_, index) => index),
          (index) =>
            writeApk(
              `app/build/outputs/apk/batch/item-${String(index).padStart(2, "0")}.apk`,
              `2026-02-01T00:00:${String(index).padStart(2, "0")}.000Z`,
            ),
        );
        const capped = yield* discoverWorkspaceApks(root);
        expect(capped).toHaveLength(20);
        expect(capped[0]).toBe(extraNewest[19]);
        expect(capped[19]).toBe(extraNewest[0]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("returns an empty array when workspaceRoot does not exist", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-missing-" });
      const missingRoot = path.join(tempDir, "does-not-exist");

      const found = yield* discoverWorkspaceApks(missingRoot);
      expect(found).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not escape workspace via directory symlinks and deduplicates symlinked APKs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-outside-" });
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-sym-" });

        const outsideApk = path.join(outside, "secret.apk");
        yield* fs.writeFileString(outsideApk, "apk");

        const insideDir = path.join(root, "app/build/outputs/apk/debug");
        yield* fs.makeDirectory(insideDir, { recursive: true });
        const insideApk = path.join(insideDir, "app-debug.apk");
        yield* fs.writeFileString(insideApk, "apk");
        yield* fs.symlink(insideApk, path.join(root, "latest.apk"));
        yield* fs.symlink(outside, path.join(insideDir, "escape-link"));
        // Candidate parent directory symlink pointing outside workspace must also be skipped.
        yield* fs.makeDirectory(path.join(root, "build/app/outputs"), { recursive: true });
        yield* fs.symlink(outside, path.join(root, "build/app/outputs/flutter-apk"));

        const found = yield* discoverWorkspaceApks(root);
        expect(found).toHaveLength(1);
        expect(found.some((entry) => entry.includes("secret.apk"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
