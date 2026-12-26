// oxlint-disable effecttsgo/node-builtin-import -- Test spins up a real local upstream HTTP + WebSocket server to prove end-to-end proxy semantics.
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthAccessTokenType,
  AuthAccessWriteScope,
  AuthBrowserBridgeConnectScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  PEER_LINK_THREAD_STREAM_ROUTE,
  SSH_BRIDGE_AUTH_HEADER,
  SSH_BRIDGE_AUTH_STATUS_HEADER,
  SSH_BRIDGE_MARKER_HEADER,
  SSH_BRIDGE_TICKET_QUERY_PARAM,
  buildSshBridgeAssetPathPrefix,
  buildSshBridgePathPrefix,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { TestClock } from "effect/testing";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { isDirectRouteRequest, isTailscalePeerRequest } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { isPeerRoute } from "../peer/noiseTrust.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSshEnvironmentManager from "./ServerSshEnvironmentManager.ts";
import * as SshBridgeProxy from "./SshBridgeProxy.ts";
import * as SshBridgeTickets from "./SshBridgeTickets.ts";
import { makeSpanCollector } from "../testUtils/spanCollector.ts";

interface UpstreamRequestLog {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

const REMOTE_ENV_ID = EnvironmentId.make("env-remote-b");

const startMockRemoteServer = Effect.acquireRelease(
  Effect.promise(async () => {
    const requests: Array<UpstreamRequestLog> = [];
    const pairingCalls: Array<Record<string, unknown>> = [];
    let onMcpData: ((chunk: Buffer) => void) | null = null;
    let startedMcpRequests = 0;
    let hostTokenVersion = 1;
    let serverVersion = "0.1.14";
    let grantedHostScope = "orchestration:read orchestration:operate access:write";
    let rejectUnknownScopeWith400 = false;
    let rejectFirstHostToken:
      | false
      | "auth"
      | "scope"
      | "bad_request_empty"
      | "bad_request_invalid_scope"
      | "bad_request_other" = false;

    const server = NodeHttp.createServer((req, res) => {
      if (req.url === "/mcp" && req.method === "POST") {
        startedMcpRequests += 1;
      }
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        if (req.url === "/mcp" && req.method === "POST") {
          onMcpData?.(chunk);
        }
      });
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        requests.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers: req.headers,
          body: rawBody,
        });

        if (req.url === "/.well-known/t3/environment") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              environmentId: REMOTE_ENV_ID,
              label: "Isolated Host B",
              platform: { os: "linux", arch: "x64", machine: "server" },
              serverVersion,
              capabilities: {
                repositoryIdentity: true,
                peerLinks: true,
                mcpModeLimitHeader: true,
                linkFence: true,
              },
            }),
          );
          return;
        }
        if (req.url === "/oauth/token" && req.method === "POST") {
          const token = `host-b-token-v${hostTokenVersion++}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: token,
              issued_token_type: AuthAccessTokenType,
              token_type: "Bearer",
              expires_in: 3600,
              scope: grantedHostScope,
            }),
          );
          return;
        }
        if (req.url === "/api/auth/pairing-token" && req.method === "POST") {
          if (rejectFirstHostToken === "auth") {
            rejectFirstHostToken = false;
            res.writeHead(401, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                _tag: "EnvironmentAuthInvalidError",
                code: "auth_invalid",
                reason: "invalid_token",
                message: "Revoked",
              }),
            );
            return;
          }
          if (rejectFirstHostToken === "scope") {
            rejectFirstHostToken = false;
            res.writeHead(403, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                _tag: "EnvironmentScopeRequiredError",
                code: "insufficient_scope",
                requiredScope: AuthBrowserBridgeConnectScope,
                traceId: "trace-scope-1",
              }),
            );
            return;
          }
          if (rejectFirstHostToken === "bad_request_empty") {
            rejectFirstHostToken = false;
            res.writeHead(400);
            res.end();
            return;
          }
          if (rejectFirstHostToken === "bad_request_invalid_scope") {
            rejectFirstHostToken = false;
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                _tag: "EnvironmentRequestInvalidError",
                code: "invalid_request",
                reason: "invalid_scope",
                traceId: "trace-invalid-scope-1",
              }),
            );
            return;
          }
          if (rejectFirstHostToken === "bad_request_other") {
            rejectFirstHostToken = false;
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                _tag: "EnvironmentRequestInvalidError",
                code: "invalid_request",
                reason: "session_key_required",
                traceId: "trace-other-400",
              }),
            );
            return;
          }
          const payload = JSON.parse(rawBody) as Record<string, unknown>;
          if (
            rejectUnknownScopeWith400 &&
            Array.isArray(payload.scopes) &&
            payload.scopes.includes(AuthBrowserBridgeConnectScope)
          ) {
            res.writeHead(400);
            res.end();
            return;
          }
          pairingCalls.push(payload);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `pair-${pairingCalls.length}`,
              credential: `code-for-${String(payload.purpose ?? "client")}-${String(payload.access ?? "scopes")}`,
              label: payload.label,
              expiresAt: "2099-01-01T00:00:00.000Z",
              ...(payload.purpose ? { purpose: payload.purpose } : {}),
              ...(payload.access ? { access: payload.access } : {}),
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/assets/tok/")) {
          const file = req.url.slice("/api/assets/tok/".length);
          const body = file.endsWith(".css")
            ? "body{color:red}"
            : '<link rel="stylesheet" href="style.css">';
          res.writeHead(200, {
            "content-type": file.endsWith(".css") ? "text/css" : "text/html",
            "content-length": String(Buffer.byteLength(body)),
            "set-cookie": "b_cookie=should_not_leak",
            "access-control-allow-origin": "https://evil.invalid",
            "access-control-allow-credentials": "true",
          });
          res.end(body);
          return;
        }
        if (req.url === PEER_LINK_THREAD_STREAM_ROUTE && req.method === "GET") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.write("data: hello\n\n");
          // Hold open until client/proxy disconnects.
          req.on("close", () => {
            res.end();
          });
          return;
        }
        if (
          req.url === "/api/device-hub/screenshot" ||
          req.url === "/api/preview-stream/download" ||
          req.url === "/api/preview-stream/upload"
        ) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ route: req.url, method: req.method }));
          return;
        }
        if (req.url === "/mcp" && req.method === "POST") {
          const status = rawBody.includes('"trigger-500"') ? 500 : 200;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: status === 200,
              host: req.headers.host,
              proto: req.headers["x-forwarded-proto"],
            }),
          );
          return;
        }
        if (req.url === "/api/auth/session") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              authorization: req.headers.authorization ?? null,
              cookie: req.headers.cookie ?? null,
              bridgeHeader: req.headers[SSH_BRIDGE_AUTH_HEADER] ?? null,
              host: req.headers.host ?? null,
              forwardedProto: req.headers["x-forwarded-proto"] ?? null,
              forwarded: req.headers.forwarded ?? null,
              sshBridged: req.headers[SSH_BRIDGE_MARKER_HEADER] ?? null,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
    });

    const wss = new NodeWS.WebSocketServer({ noServer: true });
    const wsConnections: Array<{ readonly url: string }> = [];
    server.on("upgrade", (req, socket, head) => {
      wsConnections.push({ url: req.url ?? "/" });
      if (req.url?.startsWith("/api/preview/tunnel") && req.url.includes("port=55726")) {
        const body = "Nothing accepted a connection on loopback port 55726.";
        socket.end(
          [
            "HTTP/1.1 404 Not Found",
            "Content-Type: text/plain; charset=utf-8",
            "X-T3-Tunnel-Port-Refused: 1",
            "Set-Cookie: b_ws_cookie=should_not_leak",
            "Access-Control-Allow-Origin: https://evil.invalid",
            `Content-Length: ${Buffer.byteLength(body)}`,
            "Connection: close",
            "",
            body,
          ].join("\r\n"),
        );
        return;
      }
      if (req.url?.startsWith("/api/preview/tunnel") && req.url.includes("port=55727")) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => {
          ws.send(`echo:${String(data)}`);
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return {
      httpBaseUrl: `http://127.0.0.1:${port}`,
      wsBaseUrl: `ws://127.0.0.1:${port}`,
      port,
      requests,
      getStartedMcpRequests: () => startedMcpRequests,
      pairingCalls,
      wsConnections,
      setServerVersion: (value: string, grantedScope?: string) => {
        serverVersion = value;
        if (grantedScope !== undefined) grantedHostScope = grantedScope;
      },
      setOnMcpData: (callback: ((chunk: Buffer) => void) | null) => {
        onMcpData = callback;
      },
      setRejectUnknownScopeWith400: (value: boolean) => {
        rejectUnknownScopeWith400 = value;
      },
      setRejectFirstHostToken: (
        value:
          | false
          | "auth"
          | "scope"
          | "bad_request_empty"
          | "bad_request_invalid_scope"
          | "bad_request_other",
      ) => {
        rejectFirstHostToken = value;
      },
      close: () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => server.close(() => resolve()));
        }),
    };
  }),
  (mock) => Effect.promise(() => mock.close()),
);

const makeHostALayer = (
  mockRemote: { readonly httpBaseUrl: string; readonly wsBaseUrl: string; readonly port: number },
  ensureCalls: Array<string>,
  options?: {
    readonly onEnsure?: () => Effect.Effect<void>;
    readonly tracer?: Tracer.Tracer;
  },
) => {
  const layerBase = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    FetchHttpClient.layer,
    NetService.layer,
  );
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "ssh-bridge-test-" });
  const layerSqlite = SqlitePersistence.layerMemory;
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerPolicy = ManagedPolicy.layerTest();
  const layerSettings = ServerSettings.layer.pipe(
    Layer.provide(layerPolicy),
    Layer.provide(layerSecrets),
    Layer.provide(layerSqlite),
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerEnv = ServerEnvironment.layer.pipe(
    Layer.provide(layerSettings),
    Layer.provide(layerSecrets),
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(layerSqlite),
    Layer.provide(layerPolicy),
    Layer.provide(layerSecrets),
    Layer.provide(layerEnv),
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const fakeTunnelManager = Layer.succeed(
    SshTunnel.SshEnvironmentManager,
    SshTunnel.SshEnvironmentManager.of({
      ensureEnvironment: (target, ensureOptions) =>
        Effect.gen(function* () {
          ensureCalls.push(
            `${target.alias}:${ensureOptions?.issuePairingToken ? "pair" : "ensure"}`,
          );
          if (options?.onEnsure !== undefined) {
            yield* options.onEnsure();
          }
          return {
            target,
            remotePort: mockRemote.port,
            httpBaseUrl: mockRemote.httpBaseUrl,
            wsBaseUrl: mockRemote.wsBaseUrl,
            pairingToken: ensureOptions?.issuePairingToken ? "ssh-bootstrap-token" : null,
            remoteServerKind: "managed" as const,
          };
        }),
      finishTunnelClaim: () => Effect.void,
      disconnectEnvironment: () => Effect.void,
      closeTunnel: () => Effect.void,
      closeAllTunnels: Effect.void,
      markTunnelsUnverified: Effect.void,
    }),
  );
  const layerManager = ServerSshEnvironmentManager.layerWithTunnelManager.pipe(
    Layer.provide(fakeTunnelManager),
    Layer.provide(layerEnv),
    Layer.provide(layerSecrets),
    Layer.provide(layerSqlite),
    Layer.provide(layerConfig),
    Layer.provide(layerBase),
  );
  const layerHttpServer = HttpRouter.serve(SshBridgeProxy.layer, {
    disableLogger: true,
    disableListenLog: true,
  }).pipe(
    Layer.provide(layerManager),
    Layer.provide(layerAuth),
    Layer.provide(layerBase),
    options?.tracer ? Layer.provide(Layer.succeed(Tracer.Tracer, options.tracer)) : (self) => self,
    Layer.provideMerge(NodeHttpServer.layerTest),
  );
  return Layer.mergeAll(
    layerHttpServer,
    layerManager,
    layerAuth,
    SshBridgeTickets.layer,
    NodeHttpClient.layerNodeHttp,
  ).pipe(Layer.provide(layerSecrets), Layer.provide(layerConfig), Layer.provide(layerBase));
};

it.live(
  "enforces bridge_enabled, outer auth, path hygiene, asset path-tickets, peer tokens, and live WS revocation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mockRemote = yield* startMockRemoteServer;
        const ensureCalls: Array<string> = [];
        const layer = makeHostALayer(mockRemote, ensureCalls);

        yield* Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (!("port" in address)) throw new Error("Expected TCP/Inet server address");
          const hostAOrigin = `http://127.0.0.1:${address.port}`;
          const http = yield* HttpClient.HttpClient;
          const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
          const sessions = yield* SessionStore.SessionStore;
          const tickets = yield* SshBridgeTickets.SshBridgeTickets;

          const send = (
            path: string,
            options?: {
              readonly method?: "GET" | "POST";
              readonly headers?: Record<string, string>;
              readonly body?: string;
            },
          ) => {
            const req = HttpClientRequest.make(options?.method ?? "GET")(
              `${hostAOrigin}${path}`,
            ).pipe(
              HttpClientRequest.setHeaders(options?.headers ?? {}),
              options?.body !== undefined
                ? HttpClientRequest.bodyText(
                    options.body,
                    options.headers?.["content-type"] ?? "application/json",
                  )
                : (self) => self,
            );
            return http.execute(req);
          };

          // 1. Add SSH target with default bridge_enabled = false.
          const added = yield* manager.add({
            target: { alias: "box-b", hostname: "10.0.0.2", username: "dev", port: 22 },
            label: "Isolated Host B",
          });
          assert.strictEqual(added.bridgeEnabled, false);

          const clientSession = yield* sessions.issue({
            scopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthAccessWriteScope,
            ],
          });

          // Hitting unshared bridge returns 404 WITHOUT waking SSH.
          const unsharedRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/api/auth/session`);
          assert.strictEqual(unsharedRes.status, 404);
          assert.strictEqual(ensureCalls.length, 0);

          // Enable bridging on target B.
          yield* manager.setBridgeEnabled(added.id, true);

          // Unauthenticated request returns 401 WITHOUT waking SSH.
          const unauthRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/api/auth/session`);
          assert.strictEqual(unauthRes.status, 401);
          assert.strictEqual(ensureCalls.length, 0);

          // Path traversal & nested bridge are rejected BEFORE touching SSH.
          for (const badPath of [
            `${buildSshBridgePathPrefix(added.id)}/..%2fetc/passwd`,
            `${buildSshBridgePathPrefix(added.id)}/api/ssh-bridge/otherid123/api/auth/session`,
            `${buildSshBridgePathPrefix(added.id)}/a/fake-ticket/api/auth/session`,
          ]) {
            const badRes = yield* send(badPath);
            assert.strictEqual(badRes.status, 400);
          }
          assert.strictEqual(ensureCalls.length, 0);

          // 2. Issue bridge tickets and verify HTTP proxy + header/cookie stripping.
          const issuedTickets = yield* manager.issueBridgeTicket({
            bridgeId: added.id,
            sessionId: clientSession.sessionId,
          });
          const okRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/api/auth/session`, {
            headers: {
              [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${issuedTickets.apiTicket}`,
              authorization: "Bearer inner-b-session-token",
              cookie: "t3_session=outer-a-cookie",
            },
          });
          assert.strictEqual(okRes.status, 200);
          const echoed = (yield* okRes.json) as Record<string, unknown>;
          assert.strictEqual(echoed.authorization, "Bearer inner-b-session-token");
          assert.strictEqual(echoed.cookie, null);
          assert.strictEqual(echoed.bridgeHeader, null);
          assert.strictEqual(echoed.host, `127.0.0.1:${address.port}`);
          assert.strictEqual(echoed.sshBridged, "1");
          assert.strictEqual(echoed.forwarded, "for=_t3sshbridge");
          assert.strictEqual(ensureCalls.length, 1);

          // Verify loopback/direct route checks treat bridged requests as non-direct.
          const fakeBridgedRequest = {
            headers: {
              [SSH_BRIDGE_MARKER_HEADER]: "1",
              forwarded: "for=_t3sshbridge",
            },
            source: { socket: { remoteAddress: "127.0.0.1" } },
          } as unknown as Parameters<typeof isDirectRouteRequest>[0];
          assert.strictEqual(isDirectRouteRequest(fakeBridgedRequest), false);
          assert.strictEqual(isTailscalePeerRequest(fakeBridgedRequest), false);

          // Verify outer-gate 401 carries the marker header so clients distinguish A vs B 401s.
          const unauthMarkedRes = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/auth/session`,
          );
          assert.strictEqual(unauthMarkedRes.status, 401);
          assert.strictEqual(unauthMarkedRes.headers[SSH_BRIDGE_AUTH_STATUS_HEADER], "invalid");

          // Verify mixed dot-encoding and double-slash nested bridge / mcp paths are rejected.
          for (const badPath of [
            `${buildSshBridgePathPrefix(added.id)}/.%2e/secret`,
            `${buildSshBridgePathPrefix(added.id)}/%2e./secret`,
            `${buildSshBridgePathPrefix(added.id)}//api/ssh-bridge/other1234/mcp`,
            `${buildSshBridgePathPrefix(added.id)}//mcp`,
          ]) {
            const badRes = yield* send(badPath, {
              headers: { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${issuedTickets.apiTicket}` },
            });
            assert.strictEqual(badRes.status, 400);
          }

          // Verify query-param ticket auth works on device-hub and preview-stream HTTP routes,
          // and remains rejected on non-media HTTP routes like /api/auth/session.
          for (const mediaPath of ["/api/device-hub/screenshot", "/api/preview-stream/download"]) {
            const mediaRes = yield* send(
              `${buildSshBridgePathPrefix(added.id)}${mediaPath}?${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issuedTickets.apiTicket)}`,
            );
            assert.strictEqual(mediaRes.status, 200);
          }
          const uploadRes = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/preview-stream/upload?${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issuedTickets.apiTicket)}`,
            { method: "POST", body: "abc" },
          );
          assert.strictEqual(uploadRes.status, 200);
          const sessionQueryRejected = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/auth/session?${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issuedTickets.apiTicket)}`,
          );
          assert.strictEqual(sessionQueryRejected.status, 401);

          // 3. Asset path-segment ticket works for HTML + relative sub-resources & strips B's CORS headers while keeping content-length.
          const assetPrefix = buildSshBridgeAssetPathPrefix(added.id, issuedTickets.assetTicket);
          const htmlRes = yield* send(`${assetPrefix}/api/assets/tok/index.html`);
          assert.strictEqual(htmlRes.status, 200);
          assert.strictEqual(htmlRes.headers["set-cookie"], undefined);
          assert.strictEqual(htmlRes.headers["access-control-allow-origin"], undefined);
          assert.strictEqual(htmlRes.headers["access-control-allow-credentials"], undefined);
          assert.strictEqual(
            htmlRes.headers["content-length"],
            String(Buffer.byteLength('<link rel="stylesheet" href="style.css">')),
          );
          const cssRes = yield* send(`${assetPrefix}/api/assets/tok/style.css`);
          assert.strictEqual(cssRes.status, 200);
          assert.strictEqual(yield* cssRes.text, "body{color:red}");
          // Asset path-ticket forbids POST mutations.
          const postAssetRes = yield* send(`${assetPrefix}/api/assets/tok/index.html`, {
            method: "POST",
          });
          assert.strictEqual(postAssetRes.status, 405);

          // 4. Bridge peer token allows peer-link routes and blocks non-peer routes.
          const peerPairing = yield* manager.mintBridgePeerPairing({
            bridgeId: added.id,
            access: "auto",
            label: "Server C",
          });
          assert.strictEqual(peerPairing.environmentId, REMOTE_ENV_ID);
          assert.strictEqual(peerPairing.credential, "code-for-peer-link-auto");
          assert.strictEqual(mockRemote.pairingCalls.at(-1)?.purpose, "peer-link");
          assert.strictEqual(mockRemote.pairingCalls.at(-1)?.access, "auto");

          // Verify re-bootstrapping host session when B rejects cached host token with 401 or 403 missing scope.
          mockRemote.setRejectFirstHostToken("auth");
          const clientPairing = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            clientLabel: "Phone C",
          });
          assert.strictEqual(clientPairing.environmentId, REMOTE_ENV_ID);
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]);

          mockRemote.setRejectFirstHostToken("scope");
          const clientPairingAfterScopeUpgrade = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthBrowserBridgeConnectScope,
            ],
            clientLabel: "Phone C",
          });
          assert.strictEqual(clientPairingAfterScopeUpgrade.environmentId, REMOTE_ENV_ID);
          // Host B's fresh token omits `browser-bridge:connect`, so retry narrows to B's granted scopes.
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]);

          // Older Host B rejecting unknown scope literals at HttpApi schema decode (empty 400)
          // or with EnvironmentRequestInvalidError(invalid_scope) re-bootstraps, caches granted
          // scopes for the host version, and narrows subsequent pairings without extra SSH runs.
          mockRemote.setServerVersion("0.1.15");
          mockRemote.setRejectUnknownScopeWith400(true);
          const tokenCallsBeforeEmpty400 = mockRemote.requests.filter(
            (req) => req.url === "/oauth/token",
          ).length;
          const narrowedAfterEmpty400 = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthBrowserBridgeConnectScope,
            ],
            clientLabel: "Phone C",
          });
          assert.strictEqual(narrowedAfterEmpty400.environmentId, REMOTE_ENV_ID);
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]);
          assert.strictEqual(
            mockRemote.requests.filter((req) => req.url === "/oauth/token").length,
            tokenCallsBeforeEmpty400 + 1,
          );

          // Second pairing to the same older Host B reuses cached host scopes with zero new /oauth/token calls.
          const secondNarrowed = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthBrowserBridgeConnectScope,
            ],
            clientLabel: "Tablet D",
          });
          assert.strictEqual(secondNarrowed.environmentId, REMOTE_ENV_ID);
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]);
          assert.strictEqual(
            mockRemote.requests.filter((req) => req.url === "/oauth/token").length,
            tokenCallsBeforeEmpty400 + 1,
          );
          mockRemote.setRejectUnknownScopeWith400(false);

          // Empty intersection against cached scopes falls back to bootstrapHostSession() once
          // before failing, and recovers if Host B now grants the requested scope on the same version.
          const emptyIntersectionError = yield* Effect.flip(
            manager.mintBridgeClientPairing({
              bridgeId: added.id,
              callerScopes: [AuthBrowserBridgeConnectScope],
              clientLabel: "Bridge Only",
            }),
          );
          assert.strictEqual(emptyIntersectionError.reason, "pairing_failed");
          assert.strictEqual(
            mockRemote.requests.filter((req) => req.url === "/oauth/token").length,
            tokenCallsBeforeEmpty400 + 2,
          );
          mockRemote.setServerVersion(
            "0.1.15",
            "orchestration:read orchestration:operate access:write browser-bridge:connect",
          );
          const recoveredEmptyIntersection = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [AuthBrowserBridgeConnectScope],
            clientLabel: "Bridge Only",
          });
          assert.strictEqual(recoveredEmptyIntersection.environmentId, REMOTE_ENV_ID);
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthBrowserBridgeConnectScope,
          ]);
          assert.strictEqual(
            mockRemote.requests.filter((req) => req.url === "/oauth/token").length,
            tokenCallsBeforeEmpty400 + 3,
          );

          // Version bump invalidates cached host scopes so JSON 400 invalid_scope also triggers re-bootstrap.
          mockRemote.setServerVersion(
            "0.1.16",
            "orchestration:read orchestration:operate access:write",
          );
          mockRemote.setRejectFirstHostToken("bad_request_invalid_scope");
          const narrowedAfterInvalidScope = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthBrowserBridgeConnectScope,
            ],
            clientLabel: "Phone C",
          });
          assert.strictEqual(narrowedAfterInvalidScope.environmentId, REMOTE_ENV_ID);
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]);

          // Explicit disconnect and targetVersion reconnect both clear cached host scopes even when
          // serverVersion does not change.
          yield* manager.disconnect(added.id);
          const afterDisconnect = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthBrowserBridgeConnectScope,
            ],
            clientLabel: "Phone C",
          });
          assert.strictEqual(afterDisconnect.environmentId, REMOTE_ENV_ID);
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthBrowserBridgeConnectScope,
          ]);

          mockRemote.setRejectFirstHostToken("scope");
          yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthBrowserBridgeConnectScope,
            ],
            clientLabel: "Phone C",
          });
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]);

          yield* manager.connect({ id: added.id, targetVersion: "0.1.16" });
          const afterTargetVersionReconnect = yield* manager.mintBridgeClientPairing({
            bridgeId: added.id,
            callerScopes: [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
              AuthBrowserBridgeConnectScope,
            ],
            clientLabel: "Phone C",
          });
          assert.strictEqual(afterTargetVersionReconnect.environmentId, REMOTE_ENV_ID);
          assert.deepStrictEqual(mockRemote.pairingCalls.at(-1)?.scopes, [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthBrowserBridgeConnectScope,
          ]);

          // Non-scope 400 rejections and 400 on peer-link pairings fail without redundant re-bootstrap.
          mockRemote.setServerVersion("0.1.17");
          const tokenCallsBeforeOther400 = mockRemote.requests.filter(
            (req) => req.url === "/oauth/token",
          ).length;
          mockRemote.setRejectFirstHostToken("bad_request_other");
          const other400Exit = yield* manager
            .mintBridgeClientPairing({
              bridgeId: added.id,
              callerScopes: [AuthOrchestrationReadScope],
              clientLabel: "Phone C",
            })
            .pipe(Effect.exit);
          assert.strictEqual(Exit.isFailure(other400Exit), true);
          mockRemote.setRejectFirstHostToken("bad_request_empty");
          const peer400Exit = yield* manager
            .mintBridgePeerPairing({
              bridgeId: added.id,
              access: "auto",
              includeBridgeToken: false,
            })
            .pipe(Effect.exit);
          assert.strictEqual(Exit.isFailure(peer400Exit), true);
          assert.strictEqual(
            mockRemote.requests.filter((req) => req.url === "/oauth/token").length,
            tokenCallsBeforeOther400,
          );

          const peerMcpRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/mcp`, {
            method: "POST",
            headers: {
              [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerPairing.bridgeToken}`,
              authorization: "Bearer b-mcp-token",
              "content-type": "application/json",
            },
            body: "{}",
          });
          assert.strictEqual(peerMcpRes.status, 200);

          const peerBlockedRes = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/auth/session`,
            {
              headers: { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerPairing.bridgeToken}` },
            },
          );
          assert.strictEqual(peerBlockedRes.status, 403);

          // Revoking peer token immediately blocks further peer-link calls and aborts open SSE streams.
          assert.isNotNull(peerPairing.bridgeTokenId);
          const sseResponse = yield* send(
            `${buildSshBridgePathPrefix(added.id)}${PEER_LINK_THREAD_STREAM_ROUTE}`,
            {
              headers: { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerPairing.bridgeToken}` },
            },
          );
          assert.strictEqual(sseResponse.status, 200);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const pull = yield* Stream.toPull(sseResponse.stream);
              const firstChunk = yield* pull;
              assert.isAbove(firstChunk.length, 0);
              assert.strictEqual(
                yield* manager.revokeBridgePeerToken(peerPairing.bridgeTokenId!),
                true,
              );
              const ended = yield* pull.pipe(Effect.result);
              assert.strictEqual(ended._tag, "Failure");
            }),
          );

          const revokedPeerRes = yield* send(`${buildSshBridgePathPrefix(added.id)}/mcp`, {
            method: "POST",
            headers: {
              [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerPairing.bridgeToken}`,
              "content-type": "application/json",
            },
            body: "{}",
          });
          assert.strictEqual(revokedPeerRes.status, 401);

          // 5. Real WebSocket proxying strips t3BridgeTicket and closes immediately on session revoke.
          const wsUrl = `ws://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/ws?wsTicket=b-ticket&${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issuedTickets.apiTicket)}`;
          const ws = new globalThis.WebSocket(wsUrl);
          const opened = yield* Deferred.make<void>();
          const firstMessage = yield* Deferred.make<string>();
          const closed = yield* Deferred.make<void>();
          ws.addEventListener("open", () => {
            Deferred.doneUnsafe(opened, Exit.succeed(undefined));
          });
          ws.addEventListener("message", (event) => {
            Deferred.doneUnsafe(firstMessage, Exit.succeed(String(event.data)));
          });
          ws.addEventListener("close", () => {
            Deferred.doneUnsafe(closed, Exit.succeed(undefined));
          });
          yield* Deferred.await(opened);
          assert.strictEqual(mockRemote.wsConnections.at(-1)?.url, "/ws?wsTicket=b-ticket");
          ws.send("ping-b");
          assert.strictEqual(yield* Deferred.await(firstMessage), "echo:ping-b");

          // Revoke C's session on A -> live WS closes and asset path-ticket immediately fails 401.
          yield* sessions.revoke(clientSession.sessionId);
          yield* Deferred.await(closed);
          const revokedAssetRes = yield* send(`${assetPrefix}/api/assets/tok/index.html`);
          assert.strictEqual(revokedAssetRes.status, 401);

          // Verify disabling sharing closes an active WS immediately.
          const ws2Session = yield* sessions.issue({
            scopes: [AuthOrchestrationReadScope],
          });
          const ws2Tickets = yield* tickets.issue({
            sessionId: ws2Session.sessionId,
            bridgeId: added.id,
          });
          const ws2 = new globalThis.WebSocket(
            `ws://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/ws?${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(ws2Tickets.apiTicket)}`,
          );
          const ws2Opened = yield* Deferred.make<void>();
          const ws2Closed = yield* Deferred.make<void>();
          ws2.addEventListener("open", () => {
            Deferred.doneUnsafe(ws2Opened, Exit.succeed(undefined));
          });
          ws2.addEventListener("close", () => {
            Deferred.doneUnsafe(ws2Closed, Exit.succeed(undefined));
          });
          yield* Deferred.await(ws2Opened);
          yield* manager.setBridgeEnabled(added.id, false);
          yield* Deferred.await(ws2Closed);
          yield* manager.setBridgeEnabled(added.id, true);

          // Verify Noise peer route matching and asset path-ticket observability redaction.
          assert.strictEqual(
            isPeerRoute("POST", `${buildSshBridgePathPrefix(added.id)}/mcp`),
            true,
          );
          assert.strictEqual(
            isPeerRoute("GET", `${buildSshBridgePathPrefix(added.id)}/.well-known/t3/environment`),
            true,
          );
          assert.strictEqual(
            isPeerRoute("GET", `${buildSshBridgePathPrefix(added.id)}/api/auth/session`),
            false,
          );
          assert.strictEqual(
            isPeerRoute("POST", `${buildSshBridgePathPrefix(added.id)}/api/ssh-bridge/x/mcp`),
            false,
          );

          // Verify listShared hides raw SSH alias/hostname/username/port.
          const shared = yield* manager.listShared;
          assert.strictEqual(shared.length, 1);
          assert.strictEqual(shared[0]?.bridgeId, added.id);
          assert.strictEqual(shared[0]?.environmentId, REMOTE_ENV_ID);
          assert.strictEqual("target" in (shared[0] ?? {}), false);

          // Verify direct A -> B peer pairing works with bridge_enabled=false and leaks no bridge tokens.
          yield* manager.setBridgeEnabled(added.id, false);
          const tokensBeforeDirect = (yield* manager.listBridgePeerTokens).length;
          const directPairing = yield* manager.mintBridgePeerPairing({
            bridgeId: added.id,
            access: "auto",
            includeBridgeToken: false,
          });
          assert.strictEqual(directPairing.bridgeToken, null);
          assert.strictEqual(directPairing.bridgeTokenId, null);
          assert.strictEqual((yield* manager.listBridgePeerTokens).length, tokensBeforeDirect);
          yield* manager.setBridgeEnabled(added.id, true);

          // Verify /ws/voice is allowed through WS upgrade proxy.
          const voiceSession = yield* sessions.issue({
            scopes: [AuthOrchestrationReadScope],
          });
          const voiceTickets = yield* tickets.issue({
            sessionId: voiceSession.sessionId,
            bridgeId: added.id,
          });
          const voiceWs = new globalThis.WebSocket(
            `ws://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/ws/voice?wsTicket=voice-b&${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(voiceTickets.apiTicket)}`,
          );
          const voiceOpened = yield* Deferred.make<void>();
          voiceWs.addEventListener("open", () => {
            Deferred.doneUnsafe(voiceOpened, Exit.succeed(undefined));
          });
          yield* Deferred.await(voiceOpened);
          assert.strictEqual(mockRemote.wsConnections.at(-1)?.url, "/ws/voice?wsTicket=voice-b");
          voiceWs.close();

          // Verify upstream HTTP rejection during WebSocket upgrade (e.g. /api/preview/tunnel
          // returning 404 + x-t3-tunnel-port-refused) forwards status/headers/body, strips
          // unsafe headers, and keeps the healthy SSH tunnel cached without invalidating it.
          const ensureCallsBeforeWsReject = ensureCalls.length;
          const rejectedResponse = yield* Effect.promise(
            () =>
              new Promise<{
                readonly statusCode: number | undefined;
                readonly headers: Readonly<
                  Record<string, string | ReadonlyArray<string> | undefined>
                >;
                readonly body: string;
              }>((resolve, reject) => {
                const probeWs = new NodeWS.WebSocket(
                  `ws://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/api/preview/tunnel?wsTicket=b-ticket&port=55726&${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(voiceTickets.apiTicket)}`,
                );
                probeWs.on("unexpected-response", (_req, res) => {
                  const chunks: Array<Buffer> = [];
                  res.on("data", (chunk: Buffer) => chunks.push(chunk));
                  res.once("end", () => {
                    probeWs.terminate();
                    resolve({
                      statusCode: res.statusCode,
                      headers: res.headers,
                      body: Buffer.concat(chunks).toString("utf8"),
                    });
                  });
                });
                probeWs.on("open", () => {
                  probeWs.terminate();
                  reject(new Error("Expected HTTP 404 rejection instead of WebSocket upgrade"));
                });
                probeWs.on("error", reject);
              }),
          );
          assert.strictEqual(rejectedResponse.statusCode, 404);
          assert.strictEqual(rejectedResponse.headers["x-t3-tunnel-port-refused"], "1");
          assert.strictEqual(rejectedResponse.headers["set-cookie"], undefined);
          assert.strictEqual(rejectedResponse.headers["access-control-allow-origin"], undefined);
          assert.strictEqual(
            rejectedResponse.body,
            "Nothing accepted a connection on loopback port 55726.",
          );
          const afterWsRejectRes = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/auth/session`,
            {
              headers: { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${voiceTickets.apiTicket}` },
            },
          );
          assert.strictEqual(afterWsRejectRes.status, 200);
          assert.strictEqual(ensureCalls.length, ensureCallsBeforeWsReject);

          // True upstream transport drop (no HTTP response) still returns 502 and invalidates the tunnel.
          const transportDropRes = yield* Effect.promise(
            () =>
              new Promise<{ readonly statusCode: number | undefined; readonly body: string }>(
                (resolve, reject) => {
                  const probeWs = new NodeWS.WebSocket(
                    `ws://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/api/preview/tunnel?wsTicket=b-ticket&port=55727&${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(voiceTickets.apiTicket)}`,
                  );
                  probeWs.on("unexpected-response", (_req, res) => {
                    const chunks: Array<Buffer> = [];
                    res.on("data", (chunk: Buffer) => chunks.push(chunk));
                    res.once("end", () => {
                      probeWs.terminate();
                      resolve({
                        statusCode: res.statusCode,
                        body: Buffer.concat(chunks).toString("utf8"),
                      });
                    });
                  });
                  probeWs.on("open", () => {
                    probeWs.terminate();
                    reject(new Error("Expected HTTP 502 on upstream transport drop"));
                  });
                  probeWs.on("error", reject);
                },
              ),
          );
          assert.strictEqual(transportDropRes.statusCode, 502);
          assert.include(transportDropRes.body, "ssh_bridge_upstream_unavailable");
          const afterTransportDropRes = yield* send(
            `${buildSshBridgePathPrefix(added.id)}/api/auth/session`,
            {
              headers: { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${voiceTickets.apiTicket}` },
            },
          );
          assert.strictEqual(afterTransportDropRes.status, 200);
          assert.strictEqual(ensureCalls.length, ensureCallsBeforeWsReject + 1);

          assert.strictEqual(Option.isSome(yield* manager.get(added.id)), true);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.live(
  "deduplicates cold SSH wakeups across interrupted callers, cancels on disconnect, and rejects revoked/disabled callers before forwarding",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mockRemote = yield* startMockRemoteServer;
        const ensureCalls: Array<string> = [];
        let gate: Deferred.Deferred<void> | null = null;
        let started: Deferred.Deferred<void> | null = null;
        const layer = makeHostALayer(mockRemote, ensureCalls, {
          onEnsure: () =>
            Effect.gen(function* () {
              if (started !== null) {
                yield* Deferred.succeed(started, undefined).pipe(Effect.ignore);
              }
              if (gate !== null) {
                yield* Deferred.await(gate);
              }
            }),
        });

        yield* Effect.gen(function* () {
          const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
          const httpClient = yield* HttpClient.HttpClient;
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (address._tag === "UnixPathAddress") {
            throw new Error("Expected TCP server address");
          }
          const origin = `http://127.0.0.1:${address.port}`;

          const added = yield* manager.add({
            target: { alias: "cold-b", hostname: "10.0.0.99", username: "dev", port: 22 },
            label: "Cold B",
            bridgeEnabled: true,
          });
          const peerToken = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Server C",
          });

          // 1. Two concurrent callers share one cold wakeup; interrupting caller 1 does NOT kill caller 2.
          gate = yield* Deferred.make<void>();
          started = yield* Deferred.make<void>();
          const caller1 = yield* Effect.forkChild(manager.ensureBridgeUpstream(added.id));
          yield* Deferred.await(started);
          const caller2 = yield* Effect.forkChild(manager.ensureBridgeUpstream(added.id));
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(caller1);
          yield* Deferred.succeed(gate, undefined);
          const upstream2 = yield* Fiber.join(caller2);
          assert.strictEqual(upstream2.httpBaseUrl, mockRemote.httpBaseUrl);
          assert.strictEqual(ensureCalls.length, 1);

          // 2. Revoking a peer token during a cold wakeup immediately returns 401 and never forwards to Host B.
          yield* manager.invalidateTunnel(added.id);
          gate = yield* Deferred.make<void>();
          started = yield* Deferred.make<void>();
          const requestsBeforeRevoke = mockRemote.requests.length;
          const revokedFetch = yield* Effect.forkChild(
            httpClient.execute(
              HttpClientRequest.post(`${origin}${buildSshBridgePathPrefix(added.id)}/mcp`).pipe(
                HttpClientRequest.setHeader(SSH_BRIDGE_AUTH_HEADER, `Bearer ${peerToken.secret}`),
                HttpClientRequest.bodyText('{"jsonrpc":"2.0","method":"ping"}'),
              ),
            ),
          );
          yield* Deferred.await(started);
          yield* manager.revokeBridgePeerToken(peerToken.token.id);
          const revokedRes = yield* Fiber.join(revokedFetch);
          assert.strictEqual(revokedRes.status, 401);
          yield* revokedRes.text.pipe(Effect.ignore);
          yield* Deferred.succeed(gate, undefined);
          // Even after the background wakeup finishes, no /mcp request ever hit Host B.
          yield* manager.ensureBridgeUpstream(added.id);
          assert.strictEqual(
            mockRemote.requests
              .slice(requestsBeforeRevoke)
              .some((req) => req.url.startsWith("/mcp")),
            false,
          );

          // 3. Disabling bridge sharing during a cold wakeup immediately returns 404 and never forwards to Host B.
          const peerToken2 = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Server C2",
          });
          yield* manager.invalidateTunnel(added.id);
          gate = yield* Deferred.make<void>();
          started = yield* Deferred.make<void>();
          const requestsBeforeDisable = mockRemote.requests.length;
          const disabledFetch = yield* Effect.forkChild(
            httpClient.execute(
              HttpClientRequest.post(`${origin}${buildSshBridgePathPrefix(added.id)}/mcp`).pipe(
                HttpClientRequest.setHeader(SSH_BRIDGE_AUTH_HEADER, `Bearer ${peerToken2.secret}`),
                HttpClientRequest.bodyText('{"jsonrpc":"2.0","method":"ping"}'),
              ),
            ),
          );
          yield* Deferred.await(started);
          yield* manager.setBridgeEnabled(added.id, false);
          const disabledRes = yield* Fiber.join(disabledFetch);
          assert.strictEqual(disabledRes.status, 404);
          yield* disabledRes.text.pipe(Effect.ignore);
          yield* Deferred.succeed(gate, undefined);
          // Drain/cancel step 3's background wakeup before starting step 4.
          yield* manager.disconnect(added.id);
          assert.strictEqual(
            mockRemote.requests
              .slice(requestsBeforeDisable)
              .some((req) => req.url.startsWith("/mcp")),
            false,
          );

          // 4. `disconnect` cancels an in-flight wakeup immediately without waiting on the SSH dial.
          yield* manager.setBridgeEnabled(added.id, true);
          gate = yield* Deferred.make<void>();
          started = yield* Deferred.make<void>();
          const blockedWakeup = yield* Effect.forkChild(manager.ensureBridgeUpstream(added.id));
          yield* Deferred.await(started);
          yield* manager.disconnect(added.id);
          const cancelled = yield* Fiber.join(blockedWakeup).pipe(Effect.flip);
          assert.strictEqual(cancelled.reason, "bridge_disabled");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect(
  "persists explicit connect intent, skips keep-alive idle sweep, closes idle on-demand tunnels without stopping remote servers, and restores only desired_connected hosts after activation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const mockRemote = yield* startMockRemoteServer;
        const layerBase = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          FetchHttpClient.layer,
          NetService.layer,
        );
        const layerConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "ssh-restore-test-",
        });
        const sharedStorage = yield* Layer.build(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            ServerSecretStore.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerBase)),
          ),
        );
        const layerSharedStorage = Layer.succeedContext(sharedStorage);
        const layerPolicy = ManagedPolicy.layerTest();
        const layerSettings = ServerSettings.layer.pipe(
          Layer.provide(layerPolicy),
          Layer.provide(layerSharedStorage),
          Layer.provide(layerConfig),
          Layer.provide(layerBase),
        );
        const layerEnv = ServerEnvironment.layer.pipe(
          Layer.provide(layerSettings),
          Layer.provide(layerSharedStorage),
          Layer.provide(layerConfig),
          Layer.provide(layerBase),
        );

        const buildManagerLayer = (input: {
          readonly ensureCalls: Array<string>;
          readonly closeTunnelCalls: Array<string>;
          readonly disconnectCalls: Array<string>;
          readonly onEnsure?: (alias: string) => Effect.Effect<void>;
          readonly activation: Effect.Effect<void>;
        }) =>
          ServerSshEnvironmentManager.layerWithTunnelManager.pipe(
            Layer.provide(
              Layer.succeed(
                SshTunnel.SshEnvironmentManager,
                SshTunnel.SshEnvironmentManager.of({
                  ensureEnvironment: (target) =>
                    Effect.gen(function* () {
                      input.ensureCalls.push(target.alias);
                      if (input.onEnsure !== undefined) {
                        yield* input.onEnsure(target.alias);
                      }
                      return {
                        target,
                        remotePort: mockRemote.port,
                        httpBaseUrl: mockRemote.httpBaseUrl,
                        wsBaseUrl: mockRemote.wsBaseUrl,
                        pairingToken: null,
                        remoteServerKind: "managed" as const,
                      };
                    }),
                  finishTunnelClaim: () => Effect.void,
                  disconnectEnvironment: (target) =>
                    Effect.sync(() => {
                      input.disconnectCalls.push(target.alias);
                    }),
                  closeTunnel: (target) =>
                    Effect.sync(() => {
                      input.closeTunnelCalls.push(target.alias);
                    }),
                  closeAllTunnels: Effect.void,
                  markTunnelsUnverified: Effect.void,
                }),
              ),
            ),
            Layer.provide(layerEnv),
            Layer.provide(layerSharedStorage),
            Layer.provide(layerConfig),
            Layer.provide(layerBase),
            Layer.provide(Layer.succeed(ServerActivation, input.activation)),
          );

        // First server run: connect one host explicitly, wake one on demand, disconnect one.
        const run1Ensure: Array<string> = [];
        const run1CloseTunnel: Array<string> = [];
        const run1Disconnect: Array<string> = [];
        const run1Activation = yield* Deferred.make<void>();
        yield* Deferred.succeed(run1Activation, undefined);

        const { connectedId, bridgeOnlyId, disconnectedId, oneshotPasswordId } =
          yield* Effect.scoped(
            Effect.gen(function* () {
              const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
              const connected = yield* manager.add({
                target: { alias: "connected-b", hostname: "10.0.1.1", username: "dev", port: 22 },
                label: "Connected B",
                bridgeEnabled: true,
              });
              const bridgeOnly = yield* manager.add({
                target: { alias: "bridge-only-b", hostname: "10.0.1.2", username: "dev", port: 22 },
                label: "Bridge Only B",
                bridgeEnabled: true,
              });
              const disconnected = yield* manager.add({
                target: {
                  alias: "disconnected-b",
                  hostname: "10.0.1.3",
                  username: "dev",
                  port: 22,
                },
                label: "Disconnected B",
                bridgeEnabled: true,
              });
              const oneshotPassword = yield* manager.add({
                target: { alias: "oneshot-pw-b", hostname: "10.0.1.4", username: "dev", port: 22 },
                label: "One-shot Password B",
                bridgeEnabled: true,
                password: "ephemeral-password",
                savePassword: false,
                connectNow: true,
              });

              yield* manager.connect({ id: connected.id });
              yield* manager.ensureBridgeUpstream(bridgeOnly.id);
              yield* manager.connect({ id: disconnected.id });
              yield* manager.disconnect(disconnected.id);

              // Advance past the 15-minute idle grace period.
              yield* TestClock.adjust(Duration.minutes(16));

              const listed = yield* manager.list;
              const byId = new Map(listed.map((item) => [item.id, item]));
              assert.strictEqual(byId.get(connected.id)?.status, "connected");
              assert.strictEqual(byId.get(oneshotPassword.id)?.status, "connected");
              assert.strictEqual(byId.get(bridgeOnly.id)?.status, "idle");
              assert.strictEqual(byId.get(disconnected.id)?.status, "idle");
              // Idle sweep closes only the on-demand local tunnel and never stops the remote server.
              assert.deepStrictEqual(run1CloseTunnel, ["bridge-only-b"]);
              assert.deepStrictEqual(run1Disconnect, ["disconnected-b"]);

              return {
                connectedId: connected.id,
                bridgeOnlyId: bridgeOnly.id,
                disconnectedId: disconnected.id,
                oneshotPasswordId: oneshotPassword.id,
              };
            }).pipe(
              Effect.provide(
                buildManagerLayer({
                  ensureCalls: run1Ensure,
                  closeTunnelCalls: run1CloseTunnel,
                  disconnectCalls: run1Disconnect,
                  activation: Deferred.await(run1Activation),
                }),
              ),
            ),
          );

        // Simulated restart against the same DB: stays parked before activation, then restores only connected-b.
        const run2Ensure: Array<string> = [];
        const run2CloseTunnel: Array<string> = [];
        const run2Disconnect: Array<string> = [];
        const run2Activation = yield* Deferred.make<void>();
        const restored = yield* Deferred.make<void>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
            yield* Effect.yieldNow;
            assert.deepStrictEqual(run2Ensure, []);

            yield* Deferred.succeed(run2Activation, undefined);
            yield* Deferred.await(restored);
            // Serializes behind the in-flight startup restore lock without triggering a second ensure.
            yield* manager.ensureBridgeUpstream(connectedId);

            const listed = yield* manager.list;
            const byId = new Map(listed.map((item) => [item.id, item]));
            assert.strictEqual(byId.get(connectedId)?.status, "connected");
            assert.strictEqual(byId.get(oneshotPasswordId)?.status, "idle");
            assert.strictEqual(byId.get(oneshotPasswordId)?.lastError, null);
            assert.strictEqual(byId.get(bridgeOnlyId)?.status, "idle");
            assert.strictEqual(byId.get(disconnectedId)?.status, "idle");
            assert.deepStrictEqual(run2Ensure, ["connected-b"]);
          }).pipe(
            Effect.provide(
              buildManagerLayer({
                ensureCalls: run2Ensure,
                closeTunnelCalls: run2CloseTunnel,
                disconnectCalls: run2Disconnect,
                activation: Deferred.await(run2Activation),
                onEnsure: (alias) =>
                  alias === "connected-b"
                    ? Deferred.succeed(restored, undefined).pipe(Effect.asVoid)
                    : Effect.void,
              }),
            ),
          ),
        );

        // Simulated restart where `disconnect` cancels a blocked startup restore immediately.
        const run3Ensure: Array<string> = [];
        const run3CloseTunnel: Array<string> = [];
        const run3Disconnect: Array<string> = [];
        const run3Activation = yield* Deferred.make<void>();
        const run3RestoreStarted = yield* Deferred.make<void>();
        const run3RestoreGate = yield* Deferred.make<void>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
            yield* Deferred.succeed(run3Activation, undefined);
            yield* Deferred.await(run3RestoreStarted);

            // Must complete without unblocking `run3RestoreGate`.
            yield* manager.disconnect(connectedId);
            assert.deepStrictEqual(run3Disconnect, ["connected-b"]);
            const listed = yield* manager.list;
            assert.strictEqual(listed.find((item) => item.id === connectedId)?.status, "idle");
          }).pipe(
            Effect.provide(
              buildManagerLayer({
                ensureCalls: run3Ensure,
                closeTunnelCalls: run3CloseTunnel,
                disconnectCalls: run3Disconnect,
                activation: Deferred.await(run3Activation),
                onEnsure: () =>
                  Deferred.succeed(run3RestoreStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(run3RestoreGate)),
                  ),
              }),
            ),
          ),
        );
      }),
    ),
);

it.live(
  "marks SshBridgeProxy.proxyWebSocket and handle as long-lived only after upgrade succeeds",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const allSpansEnded = yield* Deferred.make<void>();
        const { ended, tracer } = makeSpanCollector(() => {
          if (
            ended.filter((item) => item.name === "SshBridgeProxy.handle").length >= 3 &&
            ended.filter((item) => item.name === "SshBridgeProxy.proxyWebSocket").length >= 2
          ) {
            Deferred.doneUnsafe(allSpansEnded, Exit.succeed(undefined));
          }
        });
        const mockRemote = yield* startMockRemoteServer;
        const ensureCalls: Array<string> = [];
        const layer = makeHostALayer(mockRemote, ensureCalls, { tracer });

        yield* Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (!("port" in address)) throw new Error("Expected TCP/Inet server address");
          const http = yield* HttpClient.HttpClient;
          const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
          const sessions = yield* SessionStore.SessionStore;
          const tickets = yield* SshBridgeTickets.SshBridgeTickets;

          const added = yield* manager.add({
            target: { alias: "span-host-b", hostname: "10.0.0.55", username: "dev", port: 22 },
            label: "Span Host B",
            bridgeEnabled: true,
          });
          const session = yield* sessions.issue({
            scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          });
          const issued = yield* tickets.issue({
            sessionId: session.sessionId,
            bridgeId: added.id,
          });
          const prefix = buildSshBridgePathPrefix(added.id);

          // 1. Established WebSocket marks both proxyWebSocket and handle as long-lived.
          const ws = new globalThis.WebSocket(
            `ws://127.0.0.1:${address.port}${prefix}/ws/voice?wsTicket=voice-b&${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issued.apiTicket)}`,
          );
          const opened = yield* Deferred.make<void>();
          const closed = yield* Deferred.make<void>();
          ws.addEventListener("open", () => {
            Deferred.doneUnsafe(opened, Exit.succeed(undefined));
          });
          ws.addEventListener("close", () => {
            Deferred.doneUnsafe(closed, Exit.succeed(undefined));
          });
          yield* Deferred.await(opened);
          ws.close();
          yield* Deferred.await(closed);

          // 2. Rejected WebSocket upgrade (upstream 404) must NOT mark proxyWebSocket or handle as long-lived.
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const probeWs = new NodeWS.WebSocket(
                  `ws://127.0.0.1:${address.port}${prefix}/api/preview/tunnel?wsTicket=b-ticket&port=55726&${SSH_BRIDGE_TICKET_QUERY_PARAM}=${encodeURIComponent(issued.apiTicket)}`,
                );
                probeWs.on("unexpected-response", (_req, res) => {
                  res.resume();
                  res.once("end", () => {
                    probeWs.terminate();
                    resolve();
                  });
                });
                probeWs.on("open", () => {
                  probeWs.terminate();
                  reject(new Error("Expected HTTP 404 rejection"));
                });
                probeWs.on("error", reject);
              }),
          );

          // 3. Ordinary HTTP request must NOT mark handle as long-lived.
          const httpRes = yield* http.execute(
            HttpClientRequest.get(
              `http://127.0.0.1:${address.port}${prefix}/api/auth/session`,
            ).pipe(
              HttpClientRequest.setHeader(SSH_BRIDGE_AUTH_HEADER, `Bearer ${issued.apiTicket}`),
            ),
          );
          assert.strictEqual(httpRes.status, 200);
          yield* httpRes.text.pipe(Effect.ignore);

          yield* Deferred.await(allSpansEnded);

          const proxySpans = ended.filter((span) => span.name === "SshBridgeProxy.proxyWebSocket");
          const handleSpans = ended.filter((span) => span.name === "SshBridgeProxy.handle");
          assert.deepStrictEqual(
            proxySpans.map((span) => span.attributes.get("t3.trace.long_lived")),
            [true, undefined],
          );
          assert.deepStrictEqual(
            handleSpans.map((span) => span.attributes.get("t3.trace.long_lived")),
            [true, undefined, undefined],
          );

          // 4. awaitBridgeInvalidation marks long-lived only after entering the wait loop, not on immediate exits.
          const isBridgeEnabledEnded = yield* Deferred.make<void>();
          const invalidationCollector = makeSpanCollector((span) => {
            if (span.name === "ServerSshEnvironmentManager.isBridgeEnabled") {
              Deferred.doneUnsafe(isBridgeEnabledEnded, Exit.succeed(undefined));
            }
          });
          const waitFiber = yield* manager
            .awaitBridgeInvalidation(added.id)
            .pipe(Effect.withTracer(invalidationCollector.tracer), Effect.forkChild);
          yield* Deferred.await(isBridgeEnabledEnded);
          yield* manager.setBridgeEnabled(added.id, false);
          yield* Fiber.join(waitFiber);

          yield* manager
            .awaitBridgeInvalidation(added.id)
            .pipe(Effect.withTracer(invalidationCollector.tracer));

          yield* manager.setBridgeEnabled(added.id, true);
          const peerToken = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Span Peer",
          });
          yield* manager.revokeBridgePeerToken(peerToken.token.id);
          yield* manager
            .awaitBridgeInvalidation(added.id, peerToken.token.id)
            .pipe(Effect.withTracer(invalidationCollector.tracer));

          const invalidationSpans = invalidationCollector.ended.filter(
            (span) => span.name === "ServerSshEnvironmentManager.awaitBridgeInvalidation",
          );
          assert.deepStrictEqual(
            invalidationSpans.map((span) => span.attributes.get("t3.trace.long_lived")),
            [true, undefined, undefined],
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.live(
  "marks relayed SSH bridge /mcp spans as long polls only for successful t3_thread_wait calls",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const allSpansEnded = yield* Deferred.make<void>();
        const { ended, tracer } = makeSpanCollector(() => {
          if (ended.filter((item) => item.name === "SshBridgeProxy.handle").length >= 5) {
            Deferred.doneUnsafe(allSpansEnded, Exit.succeed(undefined));
          }
        });
        const mockRemote = yield* startMockRemoteServer;
        const ensureCalls: Array<string> = [];
        const layer = makeHostALayer(mockRemote, ensureCalls, { tracer });

        yield* Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (!("port" in address)) throw new Error("Expected TCP/Inet server address");
          const http = yield* HttpClient.HttpClient;
          const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;

          const added = yield* manager.add({
            target: { alias: "mcp-relay-b", hostname: "10.0.0.56", username: "dev", port: 22 },
            label: "MCP Relay B",
            bridgeEnabled: true,
          });
          const peerToken = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Server C",
          });
          const mcpUrl = `http://127.0.0.1:${address.port}${buildSshBridgePathPrefix(added.id)}/mcp`;
          const postMcp = (body: unknown) =>
            http
              .execute(
                HttpClientRequest.post(mcpUrl).pipe(
                  HttpClientRequest.setHeader(SSH_BRIDGE_AUTH_HEADER, `Bearer ${peerToken.secret}`),
                  HttpClientRequest.bodyText(JSON.stringify(body), "application/json"),
                ),
              )
              .pipe(Effect.tap((res) => res.text.pipe(Effect.ignore)));

          // 1. Successful t3_thread_wait marks handle, proxyHttp, and upstream POST as long_poll.
          const waitRes = yield* postMcp({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "t3_thread_wait", arguments: { threadId: "t-1", timeoutMs: 45_000 } },
          });
          assert.strictEqual(waitRes.status, 200);

          // 2. Ordinary t3_thread_read must NOT mark long_poll.
          const readRes = yield* postMcp({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "t3_thread_read", arguments: { threadId: "t-1" } },
          });
          assert.strictEqual(readRes.status, 200);

          // 3. Upstream 500 error on t3_thread_wait must NOT mark handle or proxyHttp as long_poll.
          const errRes = yield* postMcp({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "t3_thread_wait", arguments: { threadId: "trigger-500" } },
          });
          assert.strictEqual(errRes.status, 500);

          // 4. Indirect tool_call with whitespace-padded " t3_thread_wait " matches McpHttpServer
          // trimming and marks long_poll, while padded " t3_thread_read " stays unmarked.
          const indirectWaitRes = yield* postMcp({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "tool_call",
              arguments: {
                name: " t3_thread_wait ",
                arguments: { threadId: "t-1", timeoutMs: 45_000 },
              },
            },
          });
          assert.strictEqual(indirectWaitRes.status, 200);

          const indirectReadRes = yield* postMcp({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: {
              name: "tool_call",
              arguments: {
                name: " t3_thread_read ",
                arguments: { threadId: "t-1" },
              },
            },
          });
          assert.strictEqual(indirectReadRes.status, 200);

          yield* Deferred.await(allSpansEnded);

          const handleSpans = ended.filter((span) => span.name === "SshBridgeProxy.handle");
          const proxyHttpSpans = ended.filter((span) => span.name === "SshBridgeProxy.proxyHttp");
          const upstreamPostSpans = ended.filter(
            (span) => span.kind === "client" && span.attributes.get("url.path") === "/mcp",
          );
          assert.deepStrictEqual(
            handleSpans.map((span) => span.attributes.get("t3.trace.long_poll")),
            [true, undefined, undefined, true, undefined],
          );
          assert.deepStrictEqual(
            proxyHttpSpans.map((span) => span.attributes.get("t3.trace.long_poll")),
            [true, undefined, undefined, true, undefined],
          );
          assert.deepStrictEqual(
            upstreamPostSpans.map((span) => span.attributes.get("t3.trace.long_poll")),
            [true, undefined, true, true, undefined],
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.live(
  "bounds /mcp long-poll inspection to 64 KiB for fixed-length and chunked bodies and resumes streaming above the limit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const allSpansEnded = yield* Deferred.make<void>();
        const { ended, tracer } = makeSpanCollector(() => {
          if (ended.filter((item) => item.name === "SshBridgeProxy.handle").length >= 7) {
            Deferred.doneUnsafe(allSpansEnded, Exit.succeed(undefined));
          }
        });
        const mockRemote = yield* startMockRemoteServer;
        const ensureCalls: Array<string> = [];
        const layer = makeHostALayer(mockRemote, ensureCalls, { tracer });

        const makePaddedWaitBody = (exactBytes: number): string => {
          const prefix =
            '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"t3_thread_wait","arguments":{"threadId":"t-1","pad":"';
          const suffix = '"}}}';
          const padBytes = exactBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
          if (padBytes < 0) throw new Error(`Payload size ${exactBytes} is too small`);
          const body = `${prefix}${"a".repeat(padBytes)}${suffix}`;
          assert.strictEqual(Buffer.byteLength(body), exactBytes);
          return body;
        };

        const postRawMcp = (options: {
          readonly port: number;
          readonly path: string;
          readonly token: string;
          readonly body: string;
          readonly includeContentLength: boolean;
        }) =>
          Effect.promise(
            () =>
              new Promise<{ readonly statusCode: number | undefined; readonly body: string }>(
                (resolve, reject) => {
                  const payload = Buffer.from(options.body, "utf8");
                  const req = NodeHttp.request(
                    {
                      host: "127.0.0.1",
                      port: options.port,
                      path: options.path,
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${options.token}`,
                        ...(options.includeContentLength
                          ? { "content-length": String(payload.byteLength) }
                          : { "transfer-encoding": "chunked" }),
                      },
                    },
                    (res) => {
                      const chunks: Array<Buffer> = [];
                      res.on("data", (chunk: Buffer) => chunks.push(chunk));
                      res.once("end", () => {
                        resolve({
                          statusCode: res.statusCode,
                          body: Buffer.concat(chunks).toString("utf8"),
                        });
                      });
                    },
                  );
                  req.on("error", reject);
                  if (options.includeContentLength) {
                    req.end(payload);
                  } else {
                    const midpoint = Math.floor(payload.byteLength / 2);
                    req.write(payload.subarray(0, midpoint));
                    req.end(payload.subarray(midpoint));
                  }
                },
              ),
          );

        yield* Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (!("port" in address)) throw new Error("Expected TCP/Inet server address");
          const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;

          const added = yield* manager.add({
            target: { alias: "mcp-limit-b", hostname: "10.0.0.57", username: "dev", port: 22 },
            label: "MCP Limit B",
            bridgeEnabled: true,
          });
          const peerToken = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Server C",
          });
          const mcpPath = `${buildSshBridgePathPrefix(added.id)}/mcp`;

          const cases = [
            { size: 65_535, includeContentLength: true, expectedLongPoll: true },
            { size: 65_536, includeContentLength: true, expectedLongPoll: true },
            { size: 65_537, includeContentLength: true, expectedLongPoll: undefined },
            { size: 65_535, includeContentLength: false, expectedLongPoll: true },
            { size: 65_536, includeContentLength: false, expectedLongPoll: true },
            { size: 65_537, includeContentLength: false, expectedLongPoll: undefined },
          ] as const;

          for (const testCase of cases) {
            const payload = makePaddedWaitBody(testCase.size);
            const res = yield* postRawMcp({
              port: address.port,
              path: mcpPath,
              token: peerToken.secret,
              body: payload,
              includeContentLength: testCase.includeContentLength,
            });
            assert.strictEqual(res.statusCode, 200);
            const lastUpstream = mockRemote.requests.at(-1);
            assert.strictEqual(lastUpstream?.url, "/mcp");
            assert.strictEqual(lastUpstream?.body, payload);
          }

          // 7. Chunked upload above 64 KiB resumes streaming to upstream BEFORE EOF arrives.
          const firstUpstreamChunkSeen = yield* Deferred.make<void>();
          mockRemote.setOnMcpData(() => {
            Deferred.doneUnsafe(firstUpstreamChunkSeen, Exit.succeed(undefined));
          });
          const streamedHead = makePaddedWaitBody(65_537).slice(0, -3);
          const streamedTail = '"}}}';
          const streamingResDeferred = yield* Deferred.make<number | undefined>();
          const streamReq = NodeHttp.request(
            {
              host: "127.0.0.1",
              port: address.port,
              path: mcpPath,
              method: "POST",
              headers: {
                "content-type": "application/json",
                "transfer-encoding": "chunked",
                [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerToken.secret}`,
              },
            },
            (res) => {
              res.resume();
              res.once("end", () => {
                Deferred.doneUnsafe(streamingResDeferred, Exit.succeed(res.statusCode));
              });
            },
          );
          streamReq.on("error", (err) => {
            Deferred.doneUnsafe(streamingResDeferred, Exit.die(err));
          });
          const streamingStatusCode = yield* Effect.gen(function* () {
            // Write > 64 KiB without ending the request; only write the tail after upstream
            // observes the streamed prefix.
            streamReq.write(`${streamedHead}xxxx`);
            yield* Deferred.await(firstUpstreamChunkSeen);
            streamReq.end(streamedTail);
            return yield* Deferred.await(streamingResDeferred);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                mockRemote.setOnMcpData(null);
                streamReq.destroy();
              }),
            ),
          );
          assert.strictEqual(streamingStatusCode, 200);
          assert.strictEqual(
            mockRemote.requests.at(-1)?.body,
            `${streamedHead}xxxx${streamedTail}`,
          );

          yield* Deferred.await(allSpansEnded);

          const expectedMarks = [...cases.map((testCase) => testCase.expectedLongPoll), undefined];
          const handleSpans = ended.filter((span) => span.name === "SshBridgeProxy.handle");
          const proxyHttpSpans = ended.filter((span) => span.name === "SshBridgeProxy.proxyHttp");
          const upstreamPostSpans = ended.filter(
            (span) => span.kind === "client" && span.attributes.get("url.path") === "/mcp",
          );
          assert.deepStrictEqual(
            handleSpans.map((span) => span.attributes.get("t3.trace.long_poll")),
            expectedMarks,
          );
          assert.deepStrictEqual(
            proxyHttpSpans.map((span) => span.attributes.get("t3.trace.long_poll")),
            expectedMarks,
          );
          assert.deepStrictEqual(
            upstreamPostSpans.map((span) => span.attributes.get("t3.trace.long_poll")),
            expectedMarks,
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.live(
  "aborts paused /mcp body inspection immediately with 401 when peer token is revoked without forwarding",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const proxyHttpStarted1 = yield* Deferred.make<void>();
        const proxyHttpStarted2 = yield* Deferred.make<void>();
        let proxyHttpStarts = 0;
        const baseCollector = makeSpanCollector();
        const tracer = Tracer.make({
          span: (options) => {
            if (options.name === "SshBridgeProxy.proxyHttp") {
              proxyHttpStarts += 1;
              if (proxyHttpStarts === 1) {
                Deferred.doneUnsafe(proxyHttpStarted1, Exit.succeed(undefined));
              } else if (proxyHttpStarts === 2) {
                Deferred.doneUnsafe(proxyHttpStarted2, Exit.succeed(undefined));
              }
            }
            return baseCollector.tracer.span(options);
          },
        });
        const mockRemote = yield* startMockRemoteServer;
        const ensureCalls: Array<string> = [];
        const layer = makeHostALayer(mockRemote, ensureCalls, { tracer });

        yield* Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (!("port" in address)) throw new Error("Expected TCP/Inet server address");
          const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;

          const added = yield* manager.add({
            target: { alias: "mcp-revoke-b", hostname: "10.0.0.58", username: "dev", port: 22 },
            label: "MCP Revoke B",
            bridgeEnabled: true,
          });
          const peerToken = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Server C",
          });
          // Pre-warm the tunnel so the request enters proxyHttp body inspection immediately.
          yield* manager.ensureBridgeUpstream(added.id);
          const startedMcpBefore = mockRemote.getStartedMcpRequests();
          const mcpRequestsBefore = mockRemote.requests.filter((req) => req.url === "/mcp").length;

          const mcpPath = `${buildSshBridgePathPrefix(added.id)}/mcp`;
          const responseDeferred = yield* Deferred.make<number | undefined>();
          const chunkFlushed = yield* Deferred.make<void>();
          const req = NodeHttp.request(
            {
              host: "127.0.0.1",
              port: address.port,
              path: mcpPath,
              method: "POST",
              headers: {
                "content-type": "application/json",
                "transfer-encoding": "chunked",
                [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerToken.secret}`,
              },
            },
            (res) => {
              res.resume();
              res.once("end", () => {
                Deferred.doneUnsafe(responseDeferred, Exit.succeed(res.statusCode));
              });
            },
          );
          req.on("error", () => {
            // Expected if the paused upload socket is destroyed after receiving 401.
          });

          // Start the body upload and hold it paused without calling req.end().
          yield* Effect.gen(function* () {
            req.write('{"jsonrpc":"2.0",', () => {
              Deferred.doneUnsafe(chunkFlushed, Exit.succeed(undefined));
            });
            yield* Deferred.await(chunkFlushed);
            yield* Deferred.await(proxyHttpStarted1);
            yield* Effect.yieldNow;

            yield* manager.revokeBridgePeerToken(peerToken.token.id);
            const statusCode = yield* Deferred.await(responseDeferred);
            assert.strictEqual(statusCode, 401);
            assert.strictEqual(mockRemote.getStartedMcpRequests(), startedMcpBefore);
            assert.strictEqual(
              mockRemote.requests.filter((entry) => entry.url === "/mcp").length,
              mcpRequestsBefore,
            );
          }).pipe(Effect.ensuring(Effect.sync(() => req.destroy())));

          // Disabling bridge sharing during a paused upload also aborts immediately with 404.
          const peerToken2 = yield* manager.createBridgePeerToken({
            bridgeId: added.id,
            label: "Server C2",
          });
          const response2Deferred = yield* Deferred.make<number | undefined>();
          const chunk2Flushed = yield* Deferred.make<void>();
          const req2 = NodeHttp.request(
            {
              host: "127.0.0.1",
              port: address.port,
              path: mcpPath,
              method: "POST",
              headers: {
                "content-type": "application/json",
                "transfer-encoding": "chunked",
                [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${peerToken2.secret}`,
              },
            },
            (res) => {
              res.resume();
              res.once("end", () => {
                Deferred.doneUnsafe(response2Deferred, Exit.succeed(res.statusCode));
              });
            },
          );
          req2.on("error", () => {});
          yield* Effect.gen(function* () {
            req2.write('{"jsonrpc":"2.0",', () => {
              Deferred.doneUnsafe(chunk2Flushed, Exit.succeed(undefined));
            });
            yield* Deferred.await(chunk2Flushed);
            yield* Deferred.await(proxyHttpStarted2);
            yield* Effect.yieldNow;

            yield* manager.setBridgeEnabled(added.id, false);
            const statusCode = yield* Deferred.await(response2Deferred);
            assert.strictEqual(statusCode, 404);
            assert.strictEqual(mockRemote.getStartedMcpRequests(), startedMcpBefore);
            assert.strictEqual(
              mockRemote.requests.filter((entry) => entry.url === "/mcp").length,
              mcpRequestsBefore,
            );
          }).pipe(Effect.ensuring(Effect.sync(() => req2.destroy())));
        }).pipe(Effect.provide(layer));
      }),
    ),
);
