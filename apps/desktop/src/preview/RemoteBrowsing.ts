import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { DesktopPreviewBridge } from "@t3tools/contracts";

import { LoopbackTunnel } from "./LoopbackTunnel.ts";
import { browseUrl, listen, partitionRequests } from "./RemoteBrowsingTunnel.ts";

class RemoteBrowsingUnavailable extends Schema.TaggedError<RemoteBrowsingUnavailable>()(
  "RemoteBrowsingUnavailable",
  {},
) {}

type Group = {
  readonly owner: Electron.WebContents;
  readonly partition: string;
  readonly scope: Scope.Closeable;
  readonly guests: Set<Electron.WebContents>;
  ready: boolean;
};

const groups = new Map<string, Group>();
const sessions = new WeakMap<Electron.Session, Group>();

export const isRemoteSession = (session: Electron.Session) => sessions.has(session);
export function ownsPartition(owner: Electron.WebContents, partition: string) {
  for (const group of groups.values()) {
    if (group.ready && group.owner === owner && group.partition === partition) return true;
  }
  return false;
}

export function hardenGuest(contents: Electron.WebContents) {
  const group = sessions.get(contents.session);
  if (!group) return;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  if (!group.ready || group.owner !== contents.hostWebContents) {
    contents.close();
    return;
  }
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  group.guests.add(contents);
  contents.once("destroyed", () => group.guests.delete(contents));
}

const close = Effect.fn("RemoteBrowsing.close")(function* (id: string, group: Group) {
  if (groups.get(id) !== group) return;
  groups.delete(id);
  group.ready = false;
  yield* Scope.close(group.scope, Exit.void);
});

export const end = Effect.fn("RemoteBrowsing.end")(function* (ownerId: number, id: string) {
  const group = groups.get(id);
  if (group?.owner.id === ownerId) yield* close(id, group);
});

const networkServicePid = () =>
  Electron.app
    .getAppMetrics()
    .find(
      (metric) =>
        metric.type === "Utility" && metric.serviceName === "network.mojom.NetworkService",
    )?.pid;

export const prepare = Effect.fn("RemoteBrowsing.prepare")(function* (
  owner: Electron.WebContents,
  input: Parameters<DesktopPreviewBridge["prepareRemoteBrowsing"]>[0],
  trustedLocal: (url: URL) => boolean,
) {
  const tunnel = yield* LoopbackTunnel;
  const { sessionId, environmentId } = input;
  if (owner.isDestroyed() || groups.has(sessionId) || networkServicePid() === undefined) {
    return yield* new RemoteBrowsingUnavailable();
  }
  const group: Group = {
    owner,
    partition: "t3code-remote-browse-" + SecureRandom.uuidV4Unsafe(),
    scope: yield* Scope.make(),
    guests: new Set(),
    ready: false,
  };
  groups.set(sessionId, group);
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const release = () => runFork(close(sessionId, group));
  owner.once("did-navigate", release);
  owner.once("render-process-gone", release);
  owner.once("destroyed", release);
  yield* Scope.addFinalizer(
    group.scope,
    Effect.sync(() => {
      owner.removeListener("did-navigate", release);
      owner.removeListener("render-process-gone", release);
      owner.removeListener("destroyed", release);
    }),
  );

  const start = Effect.gen(function* () {
    if (
      !browseUrl(yield* tunnel.requestAccess(environmentId), trustedLocal) ||
      groups.get(sessionId) !== group
    )
      return yield* new RemoteBrowsingUnavailable();
    const session = Electron.session.fromPartition(group.partition, { cache: false });
    sessions.set(session, group);
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        for (const guest of group.guests) if (!guest.isDestroyed()) guest.close();
        await Promise.allSettled([
          session.closeAllConnections(),
          session.clearStorageData(),
          session.clearAuthCache(),
        ]);
      }),
    );
    const requests = partitionRequests();
    const port = yield* listen({ ...input, networkServicePid, trustedLocal, tunnel, requests });
    yield* Effect.tryPromise({
      try: async () => {
        session.setPermissionCheckHandler(() => false);
        session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        session.on("will-download", (event) => event.preventDefault());
        session.webRequest.onBeforeRequest((details, callback) => {
          const allowed = group.ready && (details.url === "about:blank" || requests.begin(details));
          callback({ cancel: !allowed });
        });
        session.webRequest.onBeforeRedirect(requests.finish);
        session.webRequest.onCompleted(requests.finish);
        session.webRequest.onErrorOccurred(requests.finish);
        session.webRequest.onHeadersReceived((details, callback) => {
          const headers = details.responseHeaders ?? {};
          for (const key of Object.keys(headers)) {
            if (["x-dns-prefetch-control", "alt-svc"].includes(key.toLowerCase()))
              delete headers[key];
          }
          callback({ responseHeaders: { ...headers, "X-DNS-Prefetch-Control": ["off"] } });
        });
        await session.setProxy({
          mode: "fixed_servers",
          proxyRules: `socks5://127.0.0.1:${port}`,
          proxyBypassRules: "<-loopback>",
        });
        await session.closeAllConnections();
      },
      catch: () => new RemoteBrowsingUnavailable(),
    });
    if (groups.get(sessionId) !== group) return yield* new RemoteBrowsingUnavailable();
    group.ready = true;
    return { partition: group.partition };
  });
  return yield* start.pipe(
    Scope.provide(group.scope),
    Effect.onError(() => close(sessionId, group)),
  );
});
