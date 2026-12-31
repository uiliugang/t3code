// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { vi } from "vite-plus/test";
import { assert, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import {
  CLOUD_CLI_PERSONAL_RELAY_SECRET,
  CLOUD_CLI_DESIRED_LINK_SECRET,
} from "../cloud/CliState.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { acquireRelayClientForLink } from "./connect.ts";

const managedExecutable = {
  status: "available",
  executablePath: "/tmp/cloudflared",
  source: "managed",
  version: RelayClient.CLOUDFLARED_VERSION,
} as const;

it.effect("does not install the relay client when the user declines the managed download", () =>
  Effect.gen(function* () {
    let installCalls = 0;
    const result = yield* acquireRelayClientForLink(
      {
        resolve: Effect.succeed({
          status: "missing",
          version: RelayClient.CLOUDFLARED_VERSION,
        }),
        install: Effect.sync(() => {
          installCalls += 1;
          return managedExecutable;
        }),
        installWithProgress: () =>
          Effect.sync(() => {
            installCalls += 1;
            return managedExecutable;
          }),
        pruneManagedVersions: Effect.void,
      },
      () => Effect.succeed(false),
      () => Effect.void,
    );

    assert.isTrue(Option.isNone(result));
    assert.equal(installCalls, 0);
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect unlink and status",
  (it) => {
    it.effect(
      "uses only the selected relay after a CLI restart and clears the session on unlink",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-personal-relay-" });
          const relayUrl = "https://my-relay.example.test";
          const refreshToken = "pr_" + "a".repeat(64);
          const requests: Array<[string, string | null]> = [];
          const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            expect(url.origin).toBe(relayUrl);
            requests.push([url.pathname, req.headers.get("authorization")]);
            if (url.pathname === "/v1/personal/login")
              return Response.json({ accountId: "personal", refreshToken, fcmProjectId: null });
            if (url.pathname === "/v1/personal/refresh")
              return Response.json({ accessToken: "personal-access-token" });
            return Response.json({ ok: true });
          });
          const run = (args: string[], env: Record<string, string> = {}) =>
            Command.runWith(makeCli(), { version: "0.0.0" })([
              "connect",
              ...args,
              "--base-dir",
              baseDir,
            ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));
          try {
            yield* run(["link", "--publish-only", "--relay", relayUrl], {
              T3CODE_RELAY_TOKEN: "master-key",
            });
            const path = `${baseDir}/userdata/secrets/${CLOUD_CLI_PERSONAL_RELAY_SECRET}.bin`;
            expect(yield* fs.readFileString(path)).not.toContain("master-key");
            yield* run(["status", "--json"]);
            const printed = (yield* TestConsole.logLines).join("\n");
            expect(printed).toContain(relayUrl);
            expect(printed).not.toContain(refreshToken);
            expect(printed).not.toContain("master-key");
            yield* run(["unlink"], { T3CODE_RELAY_URL: "https://default.example.test" });
            expect(yield* fs.exists(path)).toBe(false);
            expect(requests).toEqual([
              ["/v1/personal/login", "Bearer master-key"],
              ["/v1/personal/refresh", `Bearer ${refreshToken}`],
              [
                expect.stringMatching(/^\/v1\/client\/environment-links\//u),
                "Bearer personal-access-token",
              ],
              ["/v1/personal/logout", `Bearer ${refreshToken}`],
            ]);
          } finally {
            request.mockRestore();
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(Layer.mergeAll(Layer.fresh(TestConsole.layer), FetchHttpClient.layer)),
        ),
    );

    it.effect(
      "adds and manages a standby without replacing CLI credentials or contacting the primary",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-standby-" });
          const dir = `${baseDir}/userdata/secrets`;
          const primary = "https://primary.example.test";
          const relayUrl = "https://standby.example.test";
          const environmentId = "env-test";
          const session = JSON.stringify({
            relayUrl: primary,
            accountId: "personal",
            refreshToken: "pr_" + "a".repeat(64),
            fcmProjectId: null,
          });
          const refreshToken = "pr_" + "b".repeat(64);
          const state = yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: 3773,
          });
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(`${baseDir}/userdata/environment-id`, environmentId);
          yield* fs.writeFileString(`${dir}/${RELAY_URL_SECRET}.bin`, primary);
          yield* fs.writeFileString(`${dir}/${CLOUD_CLI_PERSONAL_RELAY_SECRET}.bin`, session);
          yield* persistServerRuntimeState({
            path: `${baseDir}/userdata/server-runtime.json`,
            state,
          });
          const relays = [{ relayUrl: primary, status: "active" }];
          const linkState = {
            linked: true,
            relayUrl: primary,
            relayIssuer: primary,
            cloudUserId: "personal",
            publishAgentActivity: false,
            relays,
          };
          let issuer = primary;
          const actions: unknown[] = [];
          const remote: Array<[string, string | null]> = [];
          const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
            const req = new Request(input, init);
            const url = new URL(req.url);
            const auth = req.headers.get("authorization");
            expect(req.redirect).toBe("error");
            if (url.origin === state.origin) {
              expect(auth).toMatch(/^Bearer /u);
              expect(auth).not.toContain("standby");
              if (url.pathname === "/api/connect/link-state") return Response.json(linkState);
              if (url.pathname === "/api/connect/link-proof") {
                expect(await req.json()).toMatchObject({
                  challenge: "challenge",
                  relayIssuer: relayUrl,
                  personalRelayUrl: relayUrl,
                });
                return Response.json("proof");
              }
              if (url.pathname === "/api/connect/relay-config") {
                expect(await req.json()).toMatchObject({
                  relayUrl,
                  environmentCredential: "standby-credential",
                  personalRelayUrl: relayUrl,
                });
                relays.push({ relayUrl, status: "standby" });
                return Response.json({ ok: true, endpointRuntimeStatus: null });
              }
              if (url.pathname === "/api/connect/relays") {
                actions.push(await req.json());
                return Response.json(linkState);
              }
              return new Response(null, { status: 404 });
            }
            expect(url.origin).toBe(relayUrl);
            remote.push([url.pathname, auth]);
            switch (url.pathname) {
              case "/v1/personal/login":
                return Response.json({ accountId: "personal", refreshToken, fcmProjectId: null });
              case "/v1/personal/refresh":
                return Response.json({ accessToken: "standby-token" });
              case "/v1/client/environment-link-challenges":
                return Response.json({ challenge: "challenge", expiresAt: "2027-01-02T00:00:00Z" });
              case "/v1/client/environment-links":
                expect(await req.json()).toMatchObject({
                  proof: "proof",
                  managedTunnelsEnabled: true,
                });
                return Response.json({
                  ok: true,
                  environmentId,
                  relayIssuer: issuer,
                  cloudUserId: "personal",
                  environmentCredential: "standby-credential",
                  cloudMintPublicKey: "key",
                  endpoint: {
                    providerKind: "cloudflare_tunnel",
                    httpBaseUrl: "https://t.example.test",
                    wsBaseUrl: "wss://t.example.test",
                  },
                  endpointRuntime: {
                    providerKind: "cloudflare_tunnel",
                    connectorToken: "connector",
                  },
                });
              case "/v1/personal/logout":
                return Response.json({ ok: true });
              default:
                return new Response(null, { status: 404 });
            }
          });
          const run = (...args: string[]) =>
            Command.runWith(makeCli(), { version: "0.0.0" })([
              "connect",
              ...args,
              "--base-dir",
              baseDir,
            ]);
          try {
            expect((yield* run("--relay", relayUrl).pipe(Effect.exit))._tag).toBe("Failure");
            expect(relays).toHaveLength(1);
            expect(remote.at(-1)).toEqual(["/v1/personal/logout", `Bearer ${refreshToken}`]);
            remote.length = 0;
            issuer = relayUrl;
            yield* run("--relay", relayUrl);
            yield* run("--relay", relayUrl);
            expect((yield* run("unlink").pipe(Effect.exit))._tag).toBe("Failure");
            yield* run("list", "--json");
            expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual({ relays });
            yield* run("switch", "--relay", relayUrl);
            yield* run("retry");
            yield* run("unlink", "--relay", relayUrl);
            expect(actions).toEqual(
              ["activate", "retry", "remove"].map((action) => ({ action, relayUrl })),
            );
            expect(remote).toEqual([
              ["/v1/personal/login", "Bearer standby-key"],
              ["/v1/personal/refresh", `Bearer ${refreshToken}`],
              ["/v1/client/environment-link-challenges", "Bearer standby-token"],
              ["/v1/client/environment-links", "Bearer standby-token"],
              ["/v1/personal/logout", `Bearer ${refreshToken}`],
            ]);
            expect(yield* fs.readFileString(`${dir}/${CLOUD_CLI_PERSONAL_RELAY_SECRET}.bin`)).toBe(
              session,
            );
            expect(yield* fs.exists(`${baseDir}/service.env`)).toBe(false);
            expect((yield* TestConsole.logLines).join("\n")).not.toMatch(
              /standby-(?:token|credential|key)|pr_/u,
            );
          } finally {
            request.mockRestore();
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { T3CODE_RELAY_TOKEN: "standby-key" } }),
              ),
              Layer.fresh(TestConsole.layer),
              FetchHttpClient.layer,
            ),
          ),
        ),
    );

    it.effect("keeps all bindings and authorization on an ambiguous offline unlink or logout", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-guard-" });
        const dir = `${baseDir}/userdata/secrets`;
        yield* fs.makeDirectory(dir, { recursive: true });
        const desired = `${dir}/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`;
        yield* fs.writeFileString(desired, "managed");
        yield* fs.writeFileString(
          `${dir}/cloud-standby-relays.bin`,
          JSON.stringify([
            {
              config: {
                relayUrl: "https://standby.example.test",
                cloudUserId: "personal",
                cloudMintPublicKey: "key",
                environmentCredential: "credential",
                endpointRuntime: null,
              },
              status: "paused",
              publishAgentActivity: false,
            },
          ]),
        );
        for (const command of ["unlink", "logout"]) {
          const result = yield* Command.runWith(makeCli(), { version: "0.0.0" })([
            "connect",
            command,
            "--base-dir",
            baseDir,
          ]).pipe(Effect.exit);
          expect(result._tag).toBe("Failure");
          expect(yield* fs.readFileString(desired)).toBe("managed");
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(Layer.fresh(TestConsole.layer), FetchHttpClient.layer)),
      ),
    );

    const runConnect = (
      recordedPid: number,
      options?: {
        readonly portFreed?: boolean;
        readonly command?: "unlink" | "status";
        readonly linkMode?: "managed" | "publish_only";
        /** Linked from desktop, web, or mobile: no CLI-desired link is stored. */
        readonly linkedByApp?: boolean;
      },
    ) =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const warnings: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const listening = NodeHttp.createServer((request, response) => {
              requests.push(`${request.method} ${request.url}`);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ ok: true, endpointRuntimeStatus: null }));
            });
            listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
          }),
          (listening) => Effect.sync(() => listening.close()),
        );
        const address = server.address();
        if (address === null || typeof address === "string") {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }
        if (options?.portFreed) {
          yield* Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          });
        }

        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-unlink-test-" });
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        });
        yield* persistServerRuntimeState({
          path: `${baseDir}/userdata/server-runtime.json`,
          state: { ...state, pid: recordedPid },
        });
        if (options?.command === "status") {
          // Status asks the server for reachability only for a managed link.
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* options.linkedByApp
            ? Effect.all([
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`,
                  "user_app_linked",
                ),
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
                  "{}",
                ),
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
                  "relay_credential",
                ),
              ])
            : fs.writeFileString(
                `${baseDir}/userdata/secrets/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`,
                options.linkMode ?? "managed",
              );
        }

        yield* Command.runWith(makeCli(), { version: "0.0.0" })([
          "connect",
          options?.command ?? "unlink",
          "--base-dir",
          baseDir,
        ]).pipe(
          // TestConsole has no reader for Console.warn.
          Effect.updateService(Console.Console, (console) => ({
            ...console,
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.join(" "));
            },
          })),
        );

        return { requests, warnings, printed: (yield* TestConsole.logLines).join("\n") };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
            FetchHttpClient.layer,
          ),
        ),
      );

    // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
    const deadPid = 4_194_305;

    it.effect("does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid);

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid, { command: "status" });

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status asks a running server to check reachability", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(process.pid, { command: "status" });

        assert.deepEqual(requests, ["POST /api/connect/reachability"]);
      }),
    );

    it.effect("asks a running server to stop its tunnel", () =>
      Effect.gen(function* () {
        const { requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
      }),
    );
  },
);
