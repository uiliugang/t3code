import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as Clock from "effect/Clock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  remoteBrowsingApprovalProof,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BrowseNetwork, connectBrowse } from "./browseEgress.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";
import * as RemoteBrowsing from "./RemoteBrowsing.ts";

const listen = (onConnection: (socket: NodeNet.Socket) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeNet.Server; sockets: Set<NodeNet.Socket> }>((resolve) => {
          const sockets = new Set<NodeNet.Socket>();
          const server = NodeNet.createServer((socket) => {
            sockets.add(socket);
            onConnection(socket);
          });
          server.listen(0, "127.0.0.1", () => resolve({ server, sockets }));
        }),
    ),
    ({ server, sockets }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
          }),
      ),
  ).pipe(Effect.map(({ server }) => ({ port: (server.address() as NodeNet.AddressInfo).port })));

/** Serves the tunnel route with real settings, auth, and session store over SQLite. */
const serveTunnel = (options?: {
  readonly enablePreviewTunnel?: boolean;
  readonly network?: typeof BrowseNetwork.Service;
  readonly managedPolicy?: ManagedPolicySummary;
}) =>
  Effect.gen(function* () {
    const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-preview-tunnel-",
    }).pipe(Layer.provide(layerNode));
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerConfig),
      Layer.provide(layerNode),
    );
    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(layerSecretStore),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(layerConfig),
      Layer.provideMerge(layerDatabase),
      Layer.provide(layerNode),
    );
    const phoneKey = makeDpopKey();
    const settingsLayer = ServerSettings.layerTest(
      {
        enablePreviewTunnel: options?.enablePreviewTunnel ?? true,
        remoteBrowsingApprover: phoneKey.thumbprint,
      },
      options?.managedPolicy,
    );
    const services = yield* Layer.build(
      HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(RemoteBrowsing.layer.pipe(Layer.provide(NodeCrypto.layer))),
        Layer.provide(Layer.succeed(BrowseNetwork, options?.network ?? (yield* BrowseNetwork))),
        Layer.provideMerge(PreviewTunnel.layer.pipe(Layer.provideMerge(settingsLayer))),
        Layer.provideMerge(layerAuth),
      ),
    );
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const settings = Context.get(services, ServerSettings.ServerSettingsService);
    const origin = new URL(
      HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
    );
    const ticketFor = (
      scopes: ReadonlyArray<AuthEnvironmentScope> = [
        AuthOrchestrationReadScope,
        AuthTerminalOperateScope,
      ],
    ) =>
      Effect.gen(function* () {
        const session = yield* auth.issueSession({ scopes });
        const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
        return { sessionId: session.sessionId, ticket: Redacted.value(ticket) };
      });
    const grant = Effect.gen(function* () {
      const browsing = Context.get(services, RemoteBrowsing.RemoteBrowsing);
      const sessions = Context.get(services, SessionStore.SessionStore);
      const paired = (key: string, scopes: readonly AuthEnvironmentScope[]) =>
        sessions
          .issue({
            subject: "paired",
            method: "dpop-access-token",
            scopes,
            proofKeyThumbprint: key,
          })
          .pipe(Effect.map((session) => ({ ...session, subject: "paired" })));
      const client = yield* paired("B".repeat(43), [AuthPreviewOperateScope]);
      const phone = yield* paired(phoneKey.thumbprint, ["access:write", AuthPreviewOperateScope]);
      const connection = yield* Scope.fork(yield* Effect.scope);
      const label = Effect.succeed("Laptop");
      const pending = yield* browsing.control(client, connection, label, { action: "request" });
      const { id, code } = pending.sessions[0]!;
      const phoneConnection = yield* Effect.scope;
      const proof = phoneKey.sign({
        ...remoteBrowsingApprovalProof(id, code),
        token: "",
        iat: Math.floor((yield* Clock.currentTimeMillis) / 1000),
      });
      yield* browsing.control(phone, phoneConnection, label, {
        action: "approve",
        id,
        code,
        proof,
      });
      const granted = yield* browsing.control(client, connection, label, { action: "connect", id });
      const token = granted.sessions[0]?.token;
      if (!token) throw new Error("Missing browser grant");
      const { ticket } = yield* auth.issueWebSocketTicket(client, { use: "media" });
      return {
        url: `ws://${origin.host}/api/preview/browse?wsTicket=${Redacted.value(ticket)}`,
        hello: JSON.stringify({ token, host: "internal.example", port: 443 }),
        revoke: browsing.control(phone, phoneConnection, label, { action: "end", id }),
      };
    });
    return {
      grant,
      origin: `ws://${origin.host}`,
      port: Number(origin.port),
      auth,
      settings,
      ticketFor,
    };
  });

const openTunnel = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(url)),
    (socket) => Effect.sync(() => socket.terminate()),
  );

/** How the route turned down a tunnel: its status, and whether it marked the port as the reason. */
const refusal = (client: NodeWS.WebSocket) =>
  Effect.promise(
    () =>
      new Promise<{ status: number | undefined; portRefused: boolean }>((resolve, reject) => {
        client.on("unexpected-response", (_request, response) =>
          resolve({
            status: response.statusCode,
            portRefused:
              response.headers[PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER] !== undefined,
          }),
        );
        client.on("open", () => reject(new Error("tunnel opened")));
        client.on("error", reject);
      }),
  );

it.effect("pipes bytes both ways between the WebSocket and the loopback port", () =>
  Effect.gen(function* () {
    const upstreamReceived: number[] = [];
    const upstream = yield* listen((socket) => {
      socket.write(Uint8Array.of(0x10, 0x11));
      socket.on("data", (chunk) => {
        upstreamReceived.push(...chunk);
        socket.write(Buffer.concat([Uint8Array.of(0xee), chunk]));
      });
    });
    const tunnel = yield* serveTunnel();
    const { ticket } = yield* tunnel.ticketFor();
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${upstream.port}&wsTicket=${ticket}`,
    );
    const clientReceived: number[] = [];
    const done = Promise.withResolvers<void>();
    client.on("error", done.reject);
    client.on("message", (data: Buffer) => {
      clientReceived.push(...data);
      if (clientReceived.length === 2) client.send(Uint8Array.of(0x01, 0x02, 0x03));
      if (clientReceived.length === 6) done.resolve();
    });
    yield* Effect.promise(() => done.promise);
    expect(upstreamReceived).toEqual([0x01, 0x02, 0x03]);
    expect(clientReceived).toEqual([0x10, 0x11, 0xee, 0x01, 0x02, 0x03]);
  }),
);

it.effect.each([
  { case: "the server's own port", target: "self", ticket: "operator", portRefused: true },
  {
    case: "a session without terminal:operate",
    target: "listed",
    ticket: "reader",
    portRefused: false,
  },
] as const)("refuses $case with 403 before dialling", ({ target, ticket, portRefused }) =>
  Effect.gen(function* () {
    let dialled = 0;
    const countDial = (socket: NodeNet.Socket) => {
      dialled++;
      socket.destroy();
    };
    const listed = yield* listen(countDial);
    const tunnel = yield* serveTunnel();
    const { ticket: issued } = yield* tunnel.ticketFor(
      ticket === "reader"
        ? [AuthOrchestrationReadScope]
        : [AuthOrchestrationReadScope, AuthTerminalOperateScope],
    );
    const port = { listed: listed.port, self: tunnel.port }[target];
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${port}&wsTicket=${issued}`,
    );
    const response = yield* refusal(client);
    expect(response).toEqual({ status: 403, portRefused });
    expect(dialled).toBe(0);
  }),
);

it.effect("closes an open tunnel when its session is revoked", () =>
  Effect.gen(function* () {
    const upstreamClosed = Promise.withResolvers<void>();
    const upstream = yield* listen((socket) => socket.on("close", () => upstreamClosed.resolve()));
    const tunnel = yield* serveTunnel();
    const { sessionId, ticket } = yield* tunnel.ticketFor();
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${upstream.port}&wsTicket=${ticket}`,
    );
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    yield* tunnel.auth.revokeSession(sessionId);
    yield* Effect.promise(() => Promise.all([clientClosed, upstreamClosed.promise]));
  }),
);

it.effect.each([
  { case: "the setting", enabled: false, policy: undefined },
  {
    case: "a policy, whatever the setting",
    enabled: true,
    policy: {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { previewTunnel: false },
    } satisfies ManagedPolicySummary,
  },
])("refuses every tunnel with 403 when $case turns it off", ({ enabled, policy }) =>
  Effect.gen(function* () {
    let dialled = 0;
    const listed = yield* listen((socket) => {
      dialled++;
      socket.destroy();
    });
    const tunnel = yield* serveTunnel({
      enablePreviewTunnel: enabled,
      ...(policy === undefined ? {} : { managedPolicy: policy }),
    });
    const { ticket } = yield* tunnel.ticketFor();
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${listed.port}&wsTicket=${ticket}`,
    );
    const status = yield* Effect.promise(
      () =>
        new Promise<{ status: number | undefined; disabled: boolean }>((resolve, reject) => {
          client.on("unexpected-response", (_request, response) =>
            resolve({
              status: response.statusCode,
              disabled:
                response.headers[PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER] !== undefined,
            }),
          );
          client.on("open", () => reject(new Error("tunnel opened")));
          client.on("error", reject);
        }),
    );
    expect(status).toEqual({ status: 403, disabled: true });
    expect(dialled).toBe(0);
  }),
);

it.effect("closes an open tunnel when the setting turns it off", () =>
  Effect.gen(function* () {
    const upstreamClosed = Promise.withResolvers<void>();
    const upstream = yield* listen((socket) => socket.on("close", () => upstreamClosed.resolve()));
    const tunnel = yield* serveTunnel();
    const { ticket } = yield* tunnel.ticketFor();
    const client = yield* openTunnel(
      `${tunnel.origin}/api/preview/tunnel?port=${upstream.port}&wsTicket=${ticket}`,
    );
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    yield* tunnel.settings.updateSettings({ enablePreviewTunnel: false });
    yield* Effect.promise(() => Promise.all([clientClosed, upstreamClosed.promise]));
  }),
);

it.effect("rejects unsafe browse targets, including a single unsafe answer in a DNS set", () =>
  Effect.gen(function* () {
    const lookups: string[] = [];
    const network = BrowseNetwork.of({
      lookup: async (host) => {
        lookups.push(host);
        return [
          { family: 4, address: "10.1.1.2" },
          { family: 6, address: "fe80::1" },
        ];
      },
      connect: () => Effect.die("unexpected dial"),
    });
    const check = (host: string, port = 443) =>
      connectBrowse(host, port).pipe(
        Effect.provideService(BrowseNetwork, network),
        Effect.provideService(HostProcess.NetworkInterfaces, () => ({
          ethernet: [
            {
              address: "192.168.1.2",
              family: "IPv4",
              internal: false,
              mac: "00:00:00:00:00:00",
              netmask: "255.255.255.0",
              cidr: "192.168.1.2/24",
            },
          ],
        })),
      );
    for (const host of [
      "127.1.2.3",
      "0.0.0.0",
      "169.254.169.254",
      "100.100.100.200",
      "168.63.129.16",
      "fd00:ec2::254",
      "fd20:ce::254",
      "192.168.1.2",
      "224.1.1.1",
      "::",
      "::1",
      "::ffff:7f00:1",
      "64:ff9b::a9fe:a9fe",
      "2002:7f00:1::1",
      "fe80::1%en0",
      "ff02::1",
      "foo.localhost.",
      "metadata.google.internal",
      "a@b",
      "mixed.example",
    ]) {
      expect(yield* check(host), host).toBeUndefined();
    }
    for (const port of [22, 2375, 3306, 6379, 9222]) {
      expect(yield* check("internal.example", port)).toBeUndefined();
    }
    expect(lookups).toEqual(["mixed.example"]);
  }),
);

it.effect("checks preview scope and the text grant before looking up a browse target", () =>
  Effect.gen(function* () {
    const attempts: string[] = [];
    const tunnel = yield* serveTunnel({
      network: {
        lookup: async (host) => {
          attempts.push(host);
          return [];
        },
        connect: () => Effect.die("unexpected dial"),
      },
    });
    const url = (ticket: string) => `${tunnel.origin}/api/preview/browse?wsTicket=${ticket}`;
    const operator = yield* tunnel.ticketFor();
    expect((yield* refusal(yield* openTunnel(url(operator.ticket)))).status).toBe(403);
    const grant = yield* tunnel.grant;
    const stolen = yield* tunnel.ticketFor([AuthPreviewOperateScope]);
    for (const [endpoint, frame] of [
      [grant.url, Buffer.from(grant.hello)],
      [grant.url, "{"],
      [grant.url, JSON.stringify({ token: "wrong", host: "internal.example", port: 443 })],
      [url(stolen.ticket), grant.hello],
    ] as const) {
      const client = yield* openTunnel(endpoint);
      client.once("open", () => client.send(frame));
      client.on("message", () => attempts.push("unexpected ack"));
      yield* Effect.promise(() => new Promise((resolve) => client.once("close", resolve)));
    }
    expect(attempts).toEqual([]);
  }),
);

it.effect("pins DNS, acknowledges before upstream bytes, and cuts both ends on revocation", () =>
  Effect.gen(function* () {
    const closed = Promise.withResolvers<void>();
    const upstream = yield* listen((socket) => {
      socket.on("close", () => closed.resolve());
      socket.write(Uint8Array.of(42));
      socket.pipe(socket);
    });
    const answers = [
      { family: 6, address: "2606:4700:4700::1111" },
      { family: 4, address: "10.1.1.2" },
    ];
    const lookups: string[] = [];
    const dialled: unknown[] = [];
    const tunnel = yield* serveTunnel({
      network: {
        lookup: async (host) => {
          lookups.push(host);
          return answers;
        },
        connect: (options) => {
          if ("port" in options) {
            options.lookup?.("internal.example", { all: true }, (_, result) =>
              dialled.push(result),
            );
          }
          return NodeSocket.makeNet({ host: "127.0.0.1", port: upstream.port });
        },
      },
    });
    const grant = yield* tunnel.grant;
    const client = yield* openTunnel(grant.url);
    const frames: number[][] = [];
    const echoed = Promise.withResolvers<void>();
    const clientClosed = new Promise((resolve) => client.once("close", resolve));
    client.on("error", echoed.reject);
    client.on("open", () => client.send(grant.hello));
    client.on("message", (data: Buffer, binary) => {
      frames.push(binary ? [...data] : []);
      if (frames.length === 2) client.send(Uint8Array.of(0, 255));
      if (frames.length === 3) echoed.resolve();
    });
    yield* Effect.promise(() => echoed.promise);
    expect(frames).toEqual([[1], [42], [0, 255]]);
    expect(lookups).toEqual(["internal.example"]);
    expect(dialled).toEqual([answers]);
    yield* grant.revoke;
    yield* Effect.promise(() => Promise.all([closed.promise, clientClosed]));
  }),
);

it.effect.each(["revocation", "timeout"] as const)(
  "closes a browsing socket on %s while DNS is pending",
  (reason) =>
    Effect.gen(function* () {
      const resolving = Promise.withResolvers<void>();
      const tunnel = yield* serveTunnel({
        network: {
          lookup: () => {
            resolving.resolve();
            return new Promise(() => {});
          },
          connect: () => Effect.die("unexpected dial"),
        },
      });
      const grant = yield* tunnel.grant;
      const client = yield* openTunnel(grant.url);
      const closed = new Promise((resolve) => client.once("close", resolve));
      client.once("open", () => client.send(grant.hello));
      yield* Effect.promise(() => resolving.promise);
      if (reason === "revocation") yield* grant.revoke;
      else yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(() => closed);
    }),
);
