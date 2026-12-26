// oxlint-disable effecttsgo/node-builtin-import -- exercises real bound CLI subprocesses against a loopback HTTP server.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeUtil from "node:util";
import { pruneAgentDeviceLaunchers } from "./AgentDeviceShim.ts";
import { bindApksimAgentLauncher } from "./ApksimAgentLauncher.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

interface RecordedBridgeRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly body: unknown;
}

const makeMockBridge = (
  handler: (request: RecordedBridgeRequest) => {
    readonly status?: number;
    readonly body: unknown;
  },
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly server: NodeHttp.Server;
          readonly origin: string;
          readonly requests: Array<RecordedBridgeRequest>;
        }>((resolve, reject) => {
          const requests: Array<RecordedBridgeRequest> = [];
          const server = NodeHttp.createServer((req, res) => {
            const chunks: Array<Buffer> = [];
            req.on("data", (chunk: Buffer) => chunks.push(chunk));
            req.on("end", () => {
              const raw = Buffer.concat(chunks).toString("utf8");
              const recorded: RecordedBridgeRequest = {
                method: req.method,
                url: req.url,
                authorization: req.headers.authorization,
                contentType: req.headers["content-type"],
                body: raw.length > 0 ? JSON.parse(raw) : undefined,
              };
              requests.push(recorded);
              const reply = handler(recorded);
              res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
              res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
            });
          });
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const port = (server.address() as NodeNet.AddressInfo).port;
            resolve({ server, origin: `http://127.0.0.1:${port}`, requests });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  );

const closedLoopbackPort = Effect.promise(
  () =>
    new Promise<number>((resolve, reject) => {
      const server = NodeNet.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as NodeNet.AddressInfo).port;
        server.close((error) => (error ? reject(error) : resolve(port)));
      });
    }),
);

describe("ApksimAgentLauncher", () => {
  it.effect(
    "writes agent-device (0o755) and apksim-target.json (0o600) under device/targets/<session>",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-files-" });
        const session = "t3-apksim-session";

        const command = yield* bindApksimAgentLauncher({
          stateDir,
          session,
          bridgeOrigin: "http://127.0.0.1:43123",
          bridgeToken: "secret-bridge-token",
          deviceId: "apksim:default",
        });

        const targetDir = path.join(stateDir, "device", "targets", session);
        expect(command).toBe(path.join(targetDir, "agent-device"));

        const dirInfo = yield* fs.stat(targetDir);
        const execInfo = yield* fs.stat(command);
        const targetPath = path.join(targetDir, "apksim-target.json");
        const targetInfo = yield* fs.stat(targetPath);
        const launcherPath = path.join(targetDir, "agent-device-launcher.mjs");

        expect(dirInfo.mode & 0o777).toBe(0o700);
        expect(execInfo.mode & 0o777).toBe(0o755);
        expect(targetInfo.mode & 0o777).toBe(0o600);
        expect(yield* fs.exists(launcherPath)).toBe(true);
        expect(JSON.parse(yield* fs.readFileString(targetPath))).toEqual({
          bridgeOrigin: "http://127.0.0.1:43123",
          bridgeToken: "secret-bridge-token",
          deviceId: "apksim:default",
          session,
        });
        expect(yield* fs.readFileString(launcherPath)).not.toContain("secret-bridge-token");

        yield* pruneAgentDeviceLaunchers({ stateDir, live: new Set() });
        expect(yield* fs.exists(targetDir)).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.ExecutablePath, process.execPath),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.live("rejects non-loopback or malformed bridgeOrigin at bind time and runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-ssrf-" });

      for (const badOrigin of [
        "http://169.254.169.254:80",
        "https://evil.example:443",
        "http://127.0.0.1:43123/extra",
        "http://user:pass@127.0.0.1:43123",
        "http://127.0.0.1",
      ]) {
        const result = yield* Effect.result(
          bindApksimAgentLauncher({
            stateDir,
            session: "t3-apksim-bad",
            bridgeOrigin: badOrigin,
            bridgeToken: "tok",
            deviceId: "apksim:default",
          }),
        );
        expect(result._tag).toBe("Failure");
      }

      const command = yield* bindApksimAgentLauncher({
        stateDir,
        session: "t3-apksim-tampered",
        bridgeOrigin: "http://127.0.0.1:43123",
        bridgeToken: "tok",
        deviceId: "apksim:default",
      });
      const targetPath = path.join(path.dirname(command), "apksim-target.json");
      yield* fs.writeFileString(
        targetPath,
        JSON.stringify({
          bridgeOrigin: "http://evil.example:8080",
          bridgeToken: "tok",
          deviceId: "apksim:default",
          session: "t3-apksim-tampered",
        }),
      );
      yield* Effect.promise(() =>
        expect(exec(command, ["snapshot"])).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("Refused apksim bridge origin"),
        }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live(
    "handles informational commands offline and refuses T3-managed commands with exit 1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-offline-" });
        const bridge = yield* makeMockBridge(() => ({ body: { ok: true } }));

        const command = yield* bindApksimAgentLauncher({
          stateDir,
          session: "t3-apksim-offline",
          bridgeOrigin: bridge.origin,
          bridgeToken: "token-offline",
          deviceId: "apksim:default",
        });

        for (const args of [[], ["help"], ["--help"], ["-h"], ["version"], ["--version"]]) {
          const result = yield* Effect.promise(() => exec(command, args));
          expect(result.stderr).toBe("");
          for (const subcommand of [
            "open",
            "install",
            "apps",
            "snapshot",
            "press",
            "tap",
            "fill",
            "type",
            "swipe",
            "gesture",
            "back",
            "home",
            "recents",
            "app-switcher",
            "screenshot",
            "settings",
            "logs",
            "compat",
            "close",
          ]) {
            expect(result.stdout).toContain(subcommand);
          }
        }

        const subHelp = yield* Effect.promise(() => exec(command, ["help", "screenshot"]));
        expect(subHelp.stdout).toContain("screenshot");
        expect(subHelp.stderr).toBe("");

        for (const managedArgs of [
          ["connect", "http://127.0.0.1:9999"],
          ["disconnect"],
          ["auth", "login"],
          ["daemon", "status"],
          ["device", "status"],
        ]) {
          yield* Effect.promise(() =>
            expect(exec(command, managedArgs)).rejects.toMatchObject({
              code: 1,
              stderr: expect.stringContaining("T3 Code"),
            }),
          );
        }

        expect(bridge.requests).toEqual([]);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.ExecutablePath, process.execPath),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.live("sends Bearer auth and command payload for snapshot -i and prints server stdout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-cmd-" });
      const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-cwd-" });
      const realWorkDir = yield* fs.realPath(workDir);
      const bridge = yield* makeMockBridge((request) => {
        const payload = request.body as { readonly command?: string };
        if (payload.command === "close") {
          return { body: { ok: false, stderr: "session already closed\n", exitCode: 3 } };
        }
        if (payload.command === "fill") {
          return { body: { ok: true, stdout: "filled\n" } };
        }
        return { body: { ok: true, stdout: '@e1 [button] "Continue"\n', exitCode: 0 } };
      });

      const command = yield* bindApksimAgentLauncher({
        stateDir,
        session: "t3-apksim-snap",
        bridgeOrigin: bridge.origin,
        bridgeToken: "tok-snap-123",
        deviceId: "apksim:pixel",
      });

      const result = yield* Effect.promise(() =>
        exec(command, ["snapshot", "-i"], { cwd: realWorkDir }),
      );
      expect(result.stdout).toBe('@e1 [button] "Continue"\n');
      expect(result.stderr).toBe("");

      const fillResult = yield* Effect.promise(() =>
        exec(command, ["fill", "@e1", "--", "--help"], { cwd: realWorkDir }),
      );
      expect(fillResult.stdout).toBe("filled\n");

      expect(bridge.requests).toEqual([
        {
          method: "POST",
          url: "/agent/command",
          authorization: "Bearer tok-snap-123",
          contentType: "application/json",
          body: {
            deviceId: "apksim:pixel",
            session: "t3-apksim-snap",
            command: "snapshot",
            args: ["-i"],
            cwd: realWorkDir,
          },
        },
        {
          method: "POST",
          url: "/agent/command",
          authorization: "Bearer tok-snap-123",
          contentType: "application/json",
          body: {
            deviceId: "apksim:pixel",
            session: "t3-apksim-snap",
            command: "fill",
            args: ["@e1", "--", "--help"],
            cwd: realWorkDir,
          },
        },
      ]);

      yield* Effect.promise(() =>
        expect(exec(command, ["close"], { cwd: realWorkDir })).rejects.toMatchObject({
          code: 3,
          stderr: "session already closed\n",
        }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("launcher writes screenshot bytes to arbitrary host path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-shot-state-" });
      const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-shot-out-" });
      const realWorkDir = yield* fs.realPath(workDir);
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52,
      ]);
      const bridge = yield* makeMockBridge((request) => {
        const payload = request.body as { readonly args?: ReadonlyArray<string> };
        const hasInlineOut = payload.args?.some((arg) => arg.startsWith("--out=")) ?? false;
        return {
          body: {
            ok: true,
            pngBase64: pngBytes.toString("base64"),
            ...(hasInlineOut ? { stdout: "Captured frame\n" } : {}),
          },
        };
      });

      const command = yield* bindApksimAgentLauncher({
        stateDir,
        session: "t3-apksim-shot",
        bridgeOrigin: bridge.origin,
        bridgeToken: "tok-shot",
        deviceId: "apksim:default",
      });

      const relativeShot = path.join("nested", "dir", "shot.png");
      const expectedPath = path.join(realWorkDir, relativeShot);
      const positionalResult = yield* Effect.promise(() =>
        exec(command, ["screenshot", relativeShot], { cwd: realWorkDir }),
      );
      expect(positionalResult.stdout).toBe(`Saved screenshot to ${expectedPath}\n`);
      expect(positionalResult.stderr).toBe("");
      expect(Buffer.from(yield* fs.readFile(expectedPath))).toEqual(pngBytes);

      const flaggedShot = path.join("via-flag", "deep", "capture.png");
      const expectedFlaggedPath = path.join(realWorkDir, flaggedShot);
      const flaggedResult = yield* Effect.promise(() =>
        exec(command, ["screenshot", "--out", flaggedShot], { cwd: realWorkDir }),
      );
      expect(flaggedResult.stdout).toBe(`Saved screenshot to ${expectedFlaggedPath}\n`);
      expect(Buffer.from(yield* fs.readFile(expectedFlaggedPath))).toEqual(pngBytes);

      const inlineFlagShot = path.join("via-inline", "capture.png");
      const expectedInlinePath = path.join(realWorkDir, inlineFlagShot);
      const inlineResult = yield* Effect.promise(() =>
        exec(command, ["screenshot", `--out=${inlineFlagShot}`], { cwd: realWorkDir }),
      );
      expect(inlineResult.stdout).toBe("Captured frame\n");
      expect(Buffer.from(yield* fs.readFile(expectedInlinePath))).toEqual(pngBytes);

      const densityShot = path.join("via-density", "capture.png");
      const expectedDensityPath = path.join(realWorkDir, densityShot);
      yield* Effect.promise(() =>
        exec(
          command,
          ["--state-dir", "/tmp/ignored-state", "screenshot", "--pixel-density", "2", densityShot],
          { cwd: realWorkDir },
        ),
      );
      expect(Buffer.from(yield* fs.readFile(expectedDensityPath))).toEqual(pngBytes);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("prints reconnect guidance and exits 1 when the bridge port is unreachable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-apksim-down-" });
      const port = yield* closedLoopbackPort;

      const command = yield* bindApksimAgentLauncher({
        stateDir,
        session: "t3-apksim-down",
        bridgeOrigin: `http://127.0.0.1:${port}`,
        bridgeToken: "tok-down",
        deviceId: "apksim:default",
      });

      yield* Effect.promise(() =>
        expect(exec(command, ["snapshot"])).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("Call device_open again to reconnect"),
        }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provideService(HostProcess.ExecutablePath, process.execPath),
      Effect.provide(NodeServices.layer),
    ),
  );
});
