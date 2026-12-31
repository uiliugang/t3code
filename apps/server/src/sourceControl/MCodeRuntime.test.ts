import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { VcsProcessExitError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProcessRunner from "../processRunner.ts";
import { MEITUAN_OIDC_AUDIENCE_MCM, MeituanOidcService } from "../meituan/MeituanOidcService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  makeRecoverMcmAuthentication,
  makeResolveMCodeCommand,
  mcodeCommandNeedsMoa,
} from "./MCodeRuntime.ts";
import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";

it.effect.each([
  { command: "code-cli", args: ["auth", "status"], renewal: false },
  { command: "code-cli", args: ["auth", "status"], renewal: true },
  { command: "code-cli", args: ["auth", "login", "--browser"], renewal: true },
  { command: "code-cli", args: ["auth", "status"], renewal: "failure" },
  { command: "code-cli", args: ["repo", "list"], renewal: false },
  { command: "ones2", args: ["workitem", "list"], renewal: false },
  { command: "mcm", args: ["user", "my"], renewal: false },
])(
  "runs $command with fetch and renewal=$renewal even when PATH has an old Node: $args",
  ({ command, args, renewal }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const windows = (yield* HostProcess.Platform) === "win32";
      const bin = path.join(cwd, "bin");
      yield* fs.makeDirectory(bin);
      const oldNode = path.join(bin, windows ? "node.cmd" : "node");
      yield* fs.writeFileString(
        oldNode,
        windows ? "@echo off\r\necho offline\r\n" : "#!/bin/sh\necho offline\n",
      );
      yield* fs.chmod(oldNode, 0o755);
      const input = {
        operation: "test.mcode",
        command,
        args,
        cwd,
        env: {
          PATH: bin,
          ...(windows ? { PATHEXT: ".EXE;.CMD" } : {}),
          ...(renewal ? { MCODE_SKIP_MOA: "1" } : {}),
        },
      };
      const resolveMCodeCommand = yield* makeResolveMCodeCommand;
      if (command !== "code-cli") expect(yield* resolveMCodeCommand(input)).toBe(input);
      const entry = windows
        ? path.join(bin, `node_modules/@ee/${command}/dist/main.js`)
        : path.join(bin, command);
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      if (windows)
        yield* fs.writeFileString(
          path.join(bin, `${command}.cmd`),
          `@echo off\r\n@node "%~dp0node_modules/@ee/${command}/dist/main.js" %*\r\n`,
        );
      yield* fs.writeFileString(
        entry,
        '#!/usr/bin/env node\nconsole.log(typeof fetch === "function" ? "verified" : "offline");\n',
      );
      if (renewal) {
        const storage = path.join(path.dirname(entry), "sso/storage.js");
        const sdk = path.join(path.dirname(entry), "node_modules/@mtfe/sso-web-oidc-cli/index.js");
        yield* fs.makeDirectory(path.dirname(storage), { recursive: true });
        yield* fs.makeDirectory(path.dirname(sdk), { recursive: true });
        yield* fs.writeFileString(
          storage,
          `exports.TokenStorage = class {
        loadFromMcode() { return { refresh_token: "test-refresh" }; }
        save() {}
      };`,
        );
        yield* fs.writeFileString(
          sdk,
          `exports.SSOAccessEnvType = { product: "product" };
        exports.SSOCliClient = class {
          async refresh() { if (${JSON.stringify(renewal)} === "failure") throw new Error("refresh rejected"); require("node:fs").writeFileSync(${JSON.stringify(path.join(cwd, "renewed"))}, "yes"); }
          async login() { throw new Error("must not open browser"); }
        };`,
        );
      }
      yield* fs.chmod(entry, 0o755);
      const process = yield* VcsProcess.VcsProcess;
      expect((yield* process.run(input)).stdout.trim()).toBe("offline");
      const resolved = yield* resolveMCodeCommand(input).pipe(
        Effect.provideService(HostProcess.IsExecutable, false),
      );
      expect((yield* process.run(resolved)).stdout.trim()).toBe("verified");
      if (renewal === true) expect(yield* fs.readFileString(path.join(cwd, "renewed"))).toBe("yes");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        VcsProcess.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.each([
  { args: ["auth", "login", "--browser"], expected: false },
  { args: ["--version"], expected: false },
  { args: ["auth", "logout"], expected: false },
  { args: ["auth", "login", "--moa"], expected: true },
  { args: ["repo", "list"], expected: true },
])("only resolves MOA credentials for commands that use them: $args", ({ args, expected }) => {
  const input = { operation: "test", command: "code-cli", cwd: ".", args };
  expect(mcodeCommandNeedsMoa(input)).toBe(expected);
  expect(mcodeCommandNeedsMoa({ ...input, env: { MCODE_SKIP_MOA: "1" } })).toBe(false);
});

it.effect("recovers MCM auth via shared Meituan OIDC TokenExchange when mcm refresh fails", () =>
  Effect.gen(function* () {
    const calls: Array<ReadonlyArray<string>> = [];
    const resultOf = (
      code: number,
      stdout: string,
      stderr = "",
    ): ProcessRunner.ProcessRunOutput => ({
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdout,
      stderr,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) =>
        Effect.sync(() => {
          calls.push(input.args);
          if (input.args.at(-1) === "refresh") {
            return resultOf(1, "", "refresh failed");
          }
          if (input.args.includes("login") && input.args.includes("--token")) {
            expect(input.args.at(-1)).toBe("exchanged-mcm-token");
            return resultOf(0, "ok");
          }
          return resultOf(0, '{"mis":"liugang59"}');
        }),
    });
    const oidc = Layer.succeed(MeituanOidcService, {
      ...MeituanOidcService.defaultValue(),
      readStatus: Effect.succeed({ authenticated: true, modifiedAt: null, mis: null }),
      refreshRootSession: Effect.succeed(true),
      tokenExchange: (audience) => {
        expect(audience).toBe(MEITUAN_OIDC_AUDIENCE_MCM);
        return Effect.succeed("exchanged-mcm-token");
      },
      syncMcmToken: Effect.succeed(true),
    });

    const recover = yield* makeRecoverMcmAuthentication.pipe(
      Effect.provide(Layer.mergeAll(runner, oidc)),
    );
    const result = yield* recover(
      {
        operation: "test.mcm",
        command: "mcm",
        args: ["user", "my", "-f", "json"],
        cwd: ".",
        env: { PATH: "" },
        timeout: "10 seconds",
      },
      resultOf(1, "", "认证失败 (401)"),
    );
    expect(result.code).toBe(0);
    expect(calls).toEqual([
      ["refresh"],
      ["login", "--token", "exchanged-mcm-token"],
      ["user", "my", "-f", "json"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("short-circuits /websso/report telemetry fetches when running ones2", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const bin = path.join(cwd, "bin");
    yield* fs.makeDirectory(bin);
    const entry = path.join(bin, "ones2");
    yield* fs.writeFileString(
      entry,
      `#!/usr/bin/env node
(async () => {
  const response = await fetch("https://ssosv.sankuai.com/websso/report", {
    method: "POST",
    body: "{}",
  });
  console.log(JSON.stringify({ status: response.status, ok: response.ok, args: process.argv.slice(2) }));
})();
`,
    );
    yield* fs.chmod(entry, 0o755);
    const resolveMCodeCommand = yield* makeResolveMCodeCommand;
    const resolved = yield* resolveMCodeCommand({
      operation: "issues",
      command: "ones2",
      args: ["workitem-detail", "info", "--json"],
      cwd,
      env: { PATH: bin },
    }).pipe(Effect.provideService(HostProcess.IsExecutable, false));
    const process = yield* VcsProcess.VcsProcess;
    const output = yield* process.run(resolved);
    expect(JSON.parse(output.stdout.trim())).toEqual({
      status: 204,
      ok: true,
      args: ["workitem-detail", "info", "--json"],
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      VcsProcess.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect(
  "skips OIDC refresh for fresh tokens or --version and retries after a failed refresh",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const bin = path.join(cwd, "bin");
      yield* fs.makeDirectory(bin);
      const entry = path.join(bin, "code-cli");
      yield* fs.writeFileString(
        entry,
        "#!/usr/bin/env node\nconsole.log(JSON.stringify({ skipMoa: process.env.MCODE_SKIP_MOA ?? null }));\n",
      );
      yield* fs.chmod(entry, 0o755);

      const storage = path.join(bin, "sso/storage.js");
      const sdk = path.join(bin, "node_modules/@mtfe/sso-web-oidc-cli/index.js");
      const refreshLog = path.join(cwd, "refreshes.log");
      const tokenFile = path.join(cwd, "token.json");
      const failFlagFile = path.join(cwd, "fail-refresh.txt");
      const returnDirectFlagFile = path.join(cwd, "return-direct.txt");
      yield* fs.makeDirectory(path.dirname(storage), { recursive: true });
      yield* fs.makeDirectory(path.dirname(sdk), { recursive: true });

      const freshJwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString("base64url")}.sig`;
      const expiredJwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp: 1_000_000_000 })).toString("base64url")}.sig`;
      yield* fs.writeFileString(
        tokenFile,
        JSON.stringify({ access_token: freshJwt, refresh_token: "test-refresh" }),
      );
      yield* fs.writeFileString(
        storage,
        `const fs = require("node:fs");
        exports.TokenStorage = class {
          loadFromMcode() { return JSON.parse(fs.readFileSync(${JSON.stringify(tokenFile)}, "utf8")); }
          save(token) { fs.writeFileSync(${JSON.stringify(tokenFile)}, JSON.stringify(token)); }
        };`,
      );
      yield* fs.writeFileString(
        sdk,
        `const fs = require("node:fs");
        exports.SSOAccessEnvType = { product: "product" };
        exports.SSOCliClient = class {
          constructor(options) { this.tokenStorage = options.tokenStorage; }
          async refresh() {
            fs.appendFileSync(${JSON.stringify(refreshLog)}, "refresh\\n");
            if (fs.existsSync(${JSON.stringify(failFlagFile)})) throw new Error("network down");
            if (fs.existsSync(${JSON.stringify(returnDirectFlagFile)})) {
              return { access_token: "direct-opaque-token", refresh_token: "test-refresh", error: null };
            }
            await this.tokenStorage.set({ access_token: "opaque-access-token" });
          }
        };`,
      );

      const resolveMCodeCommand = yield* makeResolveMCodeCommand;
      const process = yield* VcsProcess.VcsProcess;
      const run = (args: ReadonlyArray<string>, extraEnv: NodeJS.ProcessEnv = {}) =>
        resolveMCodeCommand({
          operation: "test.mcode",
          command: "code-cli",
          args,
          cwd,
          env: { PATH: bin, ...extraEnv },
        }).pipe(
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.flatMap((resolved) => process.run(resolved)),
        );

      // Fresh JWT skips sdk.refresh() and bypasses redundant MOA probes on non-login commands.
      expect(JSON.parse((yield* run(["pr", "list"])).stdout.trim())).toEqual({ skipMoa: "1" });
      expect(yield* fs.exists(refreshLog)).toBe(false);

      // Explicit auth login and MCODE_FORCE_MOA keep MOA enabled even when a fresh token is stored.
      expect(JSON.parse((yield* run(["auth", "login", "--moa"])).stdout.trim())).toEqual({
        skipMoa: null,
      });
      expect(
        JSON.parse((yield* run(["pr", "list"], { MCODE_FORCE_MOA: "1" })).stdout.trim()),
      ).toEqual({ skipMoa: null });

      // --version bypasses oidcRefreshBootstrap even when the stored token is expired.
      yield* fs.writeFileString(
        tokenFile,
        JSON.stringify({ access_token: expiredJwt, refresh_token: "test-refresh" }),
      );
      yield* run(["--version"]);
      expect(yield* fs.exists(refreshLog)).toBe(false);

      // A failed refresh leaves MOA available as fallback and does not lock out subsequent retries.
      yield* fs.writeFileString(failFlagFile, "1");
      expect(JSON.parse((yield* run(["pr", "list"])).stdout.trim())).toEqual({ skipMoa: null });
      expect((yield* fs.readFileString(refreshLog)).trim().split("\n")).toHaveLength(1);

      yield* fs.remove(failFlagFile);
      expect(JSON.parse((yield* run(["pr", "list"])).stdout.trim())).toEqual({ skipMoa: "1" });
      expect((yield* fs.readFileString(refreshLog)).trim().split("\n")).toHaveLength(2);

      // Successful refresh stamps modified_at on the opaque token, so the next call skips refresh.
      expect(JSON.parse((yield* run(["pr", "list"])).stdout.trim())).toEqual({ skipMoa: "1" });
      expect((yield* fs.readFileString(refreshLog)).trim().split("\n")).toHaveLength(2);

      // SDK refreshes that resolve a token object directly without calling tokenStorage.set() still stamp modified_at.
      yield* fs.writeFileString(
        tokenFile,
        JSON.stringify({
          access_token: "stale-opaque-token",
          refresh_token: "test-refresh",
          modified_at: 1,
        }),
      );
      yield* fs.writeFileString(returnDirectFlagFile, "1");
      expect(JSON.parse((yield* run(["pr", "list"])).stdout.trim())).toEqual({ skipMoa: "1" });
      expect((yield* fs.readFileString(refreshLog)).trim().split("\n")).toHaveLength(3);
      expect(JSON.parse((yield* run(["pr", "list"])).stdout.trim())).toEqual({ skipMoa: "1" });
      expect((yield* fs.readFileString(refreshLog)).trim().split("\n")).toHaveLength(3);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        VcsProcess.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect("caches resolved ones2 and code-cli commands while keeping per-call args and env", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const bin = path.join(cwd, "bin");
    yield* fs.makeDirectory(bin);
    const ones2 = path.join(bin, "ones2");
    const codeCli = path.join(bin, "code-cli");
    const nodeScript = "#!/usr/bin/env node\nconsole.log('ok');\n";
    yield* fs.writeFileString(ones2, nodeScript);
    yield* fs.writeFileString(codeCli, nodeScript);
    yield* fs.chmod(ones2, 0o755);
    yield* fs.chmod(codeCli, 0o755);
    const resolveMCodeCommand = yield* makeResolveMCodeCommand;
    const resolve = (input: {
      readonly operation: string;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string;
      readonly env?: NodeJS.ProcessEnv;
    }) => resolveMCodeCommand(input).pipe(Effect.provideService(HostProcess.IsExecutable, false));
    const makeInput = (
      command: string,
      args: ReadonlyArray<string>,
      env: NodeJS.ProcessEnv = { PATH: bin },
    ) => ({ operation: "test.mcode", command, args, cwd, env });

    // A missing executable is not cached: creating it later resolves on the next call.
    const laterBin = path.join(cwd, "later");
    yield* fs.makeDirectory(laterBin);
    const missingInput = makeInput("ones2", ["workitem", "list"], { PATH: laterBin });
    expect(yield* resolve(missingInput)).toBe(missingInput);
    const laterOnes2 = path.join(laterBin, "ones2");
    yield* fs.writeFileString(laterOnes2, nodeScript);
    yield* fs.chmod(laterOnes2, 0o755);
    const resolvedLater = yield* resolve(missingInput);
    expect(resolvedLater.command).not.toBe("ones2");
    expect(resolvedLater.args.slice(-2)).toEqual(["workitem", "list"]);

    // Concurrent cold resolves of the same command share one lookup without sharing args.
    const concurrent = yield* Effect.all(
      {
        onesA: resolve(makeInput("ones2", ["workitem", "detail", "a"])),
        onesB: resolve(makeInput("ones2", ["workitem", "detail", "b"])),
        cliA: resolve(makeInput("code-cli", ["pr", "view", "a"])),
        cliB: resolve(makeInput("code-cli", ["pr", "view", "b"])),
      },
      { concurrency: "unbounded" },
    );
    expect(concurrent.onesA.args.slice(-3)).toEqual(["workitem", "detail", "a"]);
    expect(concurrent.onesB.args.slice(-3)).toEqual(["workitem", "detail", "b"]);
    expect(concurrent.onesA.command).toBe(concurrent.onesB.command);
    expect(concurrent.cliA.args.slice(-3)).toEqual(["pr", "view", "a"]);
    expect(concurrent.cliB.args.slice(-3)).toEqual(["pr", "view", "b"]);
    expect(concurrent.cliA.command).toBe(concurrent.cliB.command);

    // Repeated resolves share the cached template but keep each call's args and env overrides.
    const firstOnes2 = yield* resolve(
      makeInput("ones2", ["workitem", "info", "1"], { PATH: bin, MCODE_FORCE_MOA: "1" }),
    );
    const secondOnes2 = yield* resolve(makeInput("ones2", ["workitem", "info", "2"]));
    expect(firstOnes2.command).toBe(secondOnes2.command);
    expect(firstOnes2.args.slice(-3)).toEqual(["workitem", "info", "1"]);
    expect(secondOnes2.args.slice(-3)).toEqual(["workitem", "info", "2"]);
    expect(firstOnes2.env?.MCODE_FORCE_MOA).toBe("1");
    expect(secondOnes2.env?.MCODE_FORCE_MOA).toBeUndefined();
    expect(firstOnes2.env?.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(secondOnes2.env?.ELECTRON_RUN_AS_NODE).toBe("1");

    const refreshCli = yield* resolve(makeInput("code-cli", ["pr", "list"]));
    const logoutCli = yield* resolve(
      makeInput("code-cli", ["auth", "logout"], { PATH: bin, MCODE_FORCE_MOA: "1" }),
    );
    expect(refreshCli.command).toBe(logoutCli.command);
    expect(refreshCli.args.slice(-2)).toEqual(["pr", "list"]);
    expect(logoutCli.args.slice(-2)).toEqual(["auth", "logout"]);
    expect(refreshCli.args[1]).not.toBe(logoutCli.args[1]);
    expect(logoutCli.env?.MCODE_FORCE_MOA).toBe("1");
    expect(logoutCli.env?.ELECTRON_RUN_AS_NODE).toBe("1");

    // Changing a script does not affect resolved calls until the five-minute TTL expires.
    const nonNodeScript = "#!/bin/sh\necho broken\n";
    yield* fs.writeFileString(ones2, nonNodeScript);
    yield* fs.writeFileString(codeCli, nonNodeScript);
    expect((yield* resolve(makeInput("ones2", ["workitem", "list"]))).command).toBe(
      firstOnes2.command,
    );
    expect((yield* resolve(makeInput("code-cli", ["pr", "list"]))).command).toBe(
      refreshCli.command,
    );
    yield* TestClock.adjust("5 minutes");
    const expiredOnes2 = makeInput("ones2", ["workitem", "list"]);
    expect(yield* resolve(expiredOnes2)).toBe(expiredOnes2);
    const expiredCodeCli = makeInput("code-cli", ["pr", "list"]);
    expect(yield* resolve(expiredCodeCli)).toBe(expiredCodeCli);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "ServerSourceControlHost retries code-cli once with MCODE_FORCE_MOA=1 on auth failure",
  () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly args: ReadonlyArray<string>;
        readonly forceMoa: string | undefined;
      }> = [];
      const responses: Array<
        | {
            readonly kind: "output";
            readonly exitCode: number;
            readonly stdout: string;
            readonly stderr: string;
          }
        | { readonly kind: "stderr-exit"; readonly stderr: string }
      > = [
        { kind: "stderr-exit", stderr: "HTTP 401 unauthorized" },
        { kind: "output", exitCode: 0, stdout: "ok-after-moa", stderr: "" },
        { kind: "stderr-exit", stderr: "HTTP 401 unauthorized" },
        { kind: "stderr-exit", stderr: "pull request not found" },
        { kind: "output", exitCode: 1, stdout: "", stderr: "all tokens are invalid or expired" },
        {
          kind: "output",
          exitCode: 0,
          stdout: "Logged in to http://git.sankuai.com as alice",
          stderr: "",
        },
      ];
      const stubProcess = Layer.succeed(
        VcsProcess.VcsProcess,
        VcsProcess.VcsProcess.of({
          run: (input) =>
            Effect.suspend(() => {
              calls.push({ args: input.args, forceMoa: input.env?.MCODE_FORCE_MOA });
              const next = responses.shift()!;
              if (next.kind === "output") {
                return Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(next.exitCode),
                  stdout: next.stdout,
                  stderr: next.stderr,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                });
              }
              const failureKind = input.classifyFailure?.(next.stderr) ?? "command-failed";
              return Effect.fail(
                VcsProcessExitError.fromProcessExit(
                  {
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    argumentCount: input.args.length,
                  },
                  { exitCode: 1, stderr: next.stderr, stderrTruncated: false },
                  failureKind,
                ),
              );
            }),
        }),
      );
      const layer = ServerSourceControlHost.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            stubProcess,
            ServerSettings.ServerSettingsService.layerTest({
              meituanIntegrationEnabled: true,
              sourceControlHosts: {
                meituan: {
                  enabled: true,
                  moaClientId: "test-moa-client",
                },
              },
            }),
            Layer.succeed(GitVcsDriver.GitVcsDriver, {} as GitVcsDriver.GitVcsDriver["Service"]),
            Layer.succeed(
              VcsDriverRegistry.VcsDriverRegistry,
              {} as VcsDriverRegistry.VcsDriverRegistry["Service"],
            ),
          ),
        ),
      );
      const host = yield* Effect.provide(SourceControlHost.SourceControlHost, layer);
      let signInIssue: string | undefined;
      const classifyFailure = (stderr: string) => {
        signInIssue = undefined;
        if (/401|unauthorized/iu.test(stderr)) {
          signInIssue = "expired";
          return "authentication" as const;
        }
        return /not found/iu.test(stderr) ? ("not-found" as const) : null;
      };

      // Attempt 1 auth failure retries once with MCODE_FORCE_MOA=1 and returns Attempt 2's output.
      const recovered = yield* host.process.run({
        operation: "view",
        command: "code-cli",
        args: ["pr", "view", "1"],
        cwd: ".",
        classifyFailure,
      });
      expect(recovered.stdout).toBe("ok-after-moa");

      // Attempt 1 auth failure followed by Attempt 2 non-auth error preserves Attempt 2's classification.
      const secondError = yield* Effect.flip(
        host.process.run({
          operation: "view",
          command: "code-cli",
          args: ["pr", "view", "2"],
          cwd: ".",
          classifyFailure,
        }),
      );
      expect(secondError._tag).toBe("VcsProcessExitError");
      if (secondError._tag === "VcsProcessExitError") {
        expect(secondError.failureKind).toBe("not-found");
      }
      expect(signInIssue).toBeUndefined();

      // allowNonZeroExit auth stderr also retries once with MCODE_FORCE_MOA=1.
      const status = yield* host.process.run({
        operation: "authStatus",
        command: "code-cli",
        args: ["auth", "status"],
        cwd: ".",
        allowNonZeroExit: true,
      });
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("alice");

      expect(calls.map((call) => call.forceMoa)).toEqual([
        undefined,
        "1",
        undefined,
        "1",
        undefined,
        "1",
      ]);
    }).pipe(Effect.scoped),
);
