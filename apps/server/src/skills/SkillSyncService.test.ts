import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthProvidersManageScope,
  EnvironmentHttpApi,
  EnvironmentId,
  IsoDateTime,
  PeerLinkError,
  SKILL_BLOB_CHUNK_BYTES,
  SKILL_BLOB_MAX_BYTES,
  SKILL_BLOB_MAX_CHUNKS,
  SkillId,
  TagId,
  WS_METHODS,
  type ExecutionEnvironmentCapabilities,
  type PeerLink,
  type SkillDefinition,
  type SkillInstallation,
  type SkillPropagationPolicy,
  type SkillScope,
  type SkillSourceRef,
  type SkillSyncPayload,
  type SkillSyncResult,
  type SkillTarget,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as PeerHttp from "../peer/http.ts";
import { isPeerRoute, peerRequestHeaders } from "../peer/noiseTrust.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { layerEnvironmentAuth } from "../peer/PeerLinks.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Ws from "../ws.ts";
import * as SkillBlobTransfer from "./SkillBlobTransfer.ts";
import * as SkillHost from "./SkillHost.ts";
import * as SkillManager from "./SkillManager.ts";
import * as SkillPackages from "./SkillPackages.ts";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";
import * as SkillSyncService from "./SkillSyncService.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";

const gzipAsync = NodeUtil.promisify(NodeZlib.gzip);

class PeerSkillsHttpApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.peerLink,
) {}

const makeTestEnvLayer = (
  envId: EnvironmentId,
  capabilities: Partial<ExecutionEnvironmentCapabilities> = { skillSync: true },
) =>
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(envId),
    getDescriptor: Effect.succeed({
      environmentId: envId,
      label: envId,
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "0.0.0-test",
      capabilities: {
        repositoryIdentity: true,
        ...capabilities,
      },
    }),
  });

const makeSkillNode = (
  envId: EnvironmentId,
  options?: {
    readonly meituanIntegrationEnabled?: boolean;
    readonly skillSyncBridgeOptIn?: boolean;
    readonly packagesWrapper?: (
      real: SkillPackages.SkillPackages["Service"],
    ) => SkillPackages.SkillPackages["Service"];
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: `t3-skill-sync-${envId}-` });
    const cliTargetDir = path.join(directory, "cli-export-target");
    yield* fs.makeDirectory(cliTargetDir, { recursive: true });
    const targetsRef = yield* Ref.make<ReadonlyArray<SkillTarget>>([
      { id: "cli-target", label: "CLI Target", directory: cliTargetDir },
    ]);
    const configLayer = ServerConfig.layerTest(directory, directory);
    const packagesLayer = options?.packagesWrapper
      ? Layer.effect(
          SkillPackages.SkillPackages,
          SkillPackages.SkillPackages.pipe(Effect.map(options.packagesWrapper)),
        ).pipe(Layer.provide(SkillPackages.layer))
      : SkillPackages.layer;

    const baseLayer = Layer.mergeAll(
      makeTestEnvLayer(envId),
      ServerSettings.ServerSettingsService.layerTest({
        meituanIntegrationEnabled: options?.meituanIntegrationEnabled ?? true,
        skillSyncBridgeOptIn: options?.skillSyncBridgeOptIn ?? false,
      }),
      packagesLayer,
      SkillProjectionRegistry.layer,
      SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
      Layer.succeed(SkillHost.SkillHost, {
        targets: Ref.get(targetsRef),
        discovered: Effect.succeed([]),
        busy: Effect.succeed(false),
        refresh: () => Effect.void,
      }),
    ).pipe(Layer.provideMerge(configLayer));

    const managerLayer = SkillManager.layer.pipe(Layer.provideMerge(baseLayer));
    const blobLayer = SkillBlobTransfer.layer.pipe(Layer.provideMerge(managerLayer));
    const context = yield* Layer.build(blobLayer);

    const manager = Context.get(context, SkillManager.SkillManager);
    const syncStore = Context.get(context, SkillSyncStore.SkillSyncStore);
    const blobTransfer = Context.get(context, SkillBlobTransfer.SkillBlobTransfer);
    const packages = Context.get(context, SkillPackages.SkillPackages);
    const config = Context.get(context, ServerConfig.ServerConfig);

    const seedSkill = Effect.fn("test.seedSkill")(function* (input: {
      readonly skillId: SkillId;
      readonly name: string;
      readonly description?: string;
      readonly body?: string;
      readonly extraFiles?: Readonly<Record<string, string | Uint8Array>>;
      readonly propagation: SkillPropagationPolicy;
      readonly scope?: SkillScope;
      readonly source?: SkillSourceRef;
      readonly clockMs?: number;
      readonly clockLogical?: number;
    }) {
      const staging = yield* fs.makeTempDirectoryScoped({ prefix: "t3-seed-skill-" });
      const pkgDir = path.join(staging, input.name);
      yield* fs.makeDirectory(pkgDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(pkgDir, "SKILL.md"),
        `---\nname: ${input.name}\ndescription: ${input.description ?? `Skill ${input.name}`}\n---\n${input.body ?? `Body for ${input.name}`}\n`,
      );
      for (const [relPath, content] of Object.entries(input.extraFiles ?? {})) {
        const target = path.join(pkgDir, ...relPath.split("/"));
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        if (typeof content === "string") {
          yield* fs.writeFileString(target, content);
        } else {
          yield* fs.writeFile(target, content);
        }
      }
      const inspected = yield* packages.inspect(pkgDir);
      const versionDir = path.join(
        config.stateDir,
        "skills",
        "versions",
        input.skillId,
        inspected.digest,
      );
      yield* fs.makeDirectory(path.dirname(versionDir), { recursive: true });
      yield* packages.inspect(pkgDir, versionDir);

      const clock =
        input.clockMs !== undefined
          ? {
              physicalMs: input.clockMs,
              logical: input.clockLogical ?? 0,
              environmentId: envId,
            }
          : yield* syncStore.advanceClock(envId);
      const nowIso = IsoDateTime.make("2026-12-25T10:00:00.000Z");
      const definition: SkillDefinition = {
        id: input.skillId,
        createdAt: nowIso,
        createdByEnvironmentId: envId,
        meta: {
          value: {
            name: input.name,
            description: input.description ?? `Skill ${input.name}`,
            source: input.source ?? {
              kind: "local",
              sourceId: "local",
              locator: pkgDir,
              requestedSkill: "",
            },
            policy: "manual",
          },
          clock,
        },
        desiredRelease: {
          value: {
            digest: inspected.digest,
            changeKind: "manual",
            updatedByEnvironmentId: envId,
          },
          clock,
        },
        propagation: {
          value: input.propagation,
          clock,
        },
        scope: {
          value: input.scope ?? {
            environments: { mode: "all" },
            tags: { mode: "all" },
          },
          clock,
        },
        deleted: { value: null, clock },
      };
      const installation: SkillInstallation = {
        skillId: input.skillId,
        environmentId: envId,
        installedDigest: inspected.digest,
        actualDigest: inspected.digest,
        availableUpstreamDigest: null,
        status: "installed",
        failureReason: null,
        failureDetail: null,
        localVersions: [inspected.digest],
        cliExports: [],
        lastSyncedAt: nowIso,
      };
      yield* syncStore.upsertDefinitions([definition]);
      yield* syncStore.saveInstallation(installation);
      return { definition, digest: inspected.digest, versionDir };
    });

    return {
      envId,
      directory,
      cliTargetDir,
      stateDir: config.stateDir,
      context,
      manager,
      syncStore,
      blobTransfer,
      packages,
      seedSkill,
    };
  });

type SkillNode = Effect.Success<ReturnType<typeof makeSkillNode>>;

const buildSkillSync = (
  node: SkillNode,
  peerLinksService: PeerLinks.PeerLinks["Service"],
  httpClient: HttpClient.HttpClient,
) =>
  Layer.build(
    SkillSyncService.layer.pipe(
      Layer.provide(Layer.succeedContext(node.context)),
      Layer.provide(Layer.succeed(PeerLinks.PeerLinks, peerLinksService)),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
    ),
  ).pipe(Effect.map((ctx) => Context.get(ctx, SkillSyncService.SkillSyncService)));

interface PeerRouteEntry {
  readonly envId: EnvironmentId;
  readonly url: string;
  readonly access?: "full-access" | "auto" | "read-only";
  readonly expiresAt?: DateTime.Utc | undefined;
  readonly capabilities?: Partial<ExecutionEnvironmentCapabilities> | undefined;
}

const makePeerLinksStub = (
  peers: ReadonlyArray<PeerRouteEntry>,
  options?: {
    readonly onError?: (peerId: EnvironmentId, error: string) => void;
    readonly resolveOverride?: (
      peerId: EnvironmentId,
    ) => Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError>;
  },
): PeerLinks.PeerLinks["Service"] => {
  const byId = new Map(peers.map((peer) => [peer.envId, peer] as const));
  return {
    get: (id: EnvironmentId) => {
      const entry = byId.get(id);
      if (entry === undefined) return Effect.succeedNone;
      return Effect.succeedSome({
        environmentId: id,
        label: id,
        urls: [entry.url],
        access: entry.access ?? "full-access",
        linkedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        expiresAt: entry.expiresAt ?? DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
        lastReachedAt: null,
        lastError: null,
      } as unknown as PeerLink);
    },
    resolve: (id: EnvironmentId) => {
      if (options?.resolveOverride !== undefined) {
        return options.resolveOverride(id);
      }
      const entry = byId.get(id);
      if (entry === undefined) {
        return Effect.fail(new PeerLinkError({ reason: "unreachable", message: "unknown peer" }));
      }
      return Effect.succeed({
        link: {
          environmentId: id,
          access: entry.access ?? "full-access",
        },
        url: entry.url,
        token: `token-${id}`,
        ...(entry.capabilities !== undefined
          ? { capabilities: { repositoryIdentity: true, ...entry.capabilities } }
          : {}),
      } as unknown as PeerLinks.ResolvedPeerLink);
    },
    names: Effect.succeed(
      peers.map((peer) => ({ environmentId: peer.envId, name: peer.envId })) as never,
    ),
    recordOutcome: (id: EnvironmentId, outcome: { readonly error: string | null }) =>
      Effect.sync(() => {
        if (outcome.error !== null) {
          options?.onError?.(id, outcome.error);
        }
      }),
  } as unknown as PeerLinks.PeerLinks["Service"];
};

const makeInMemoryPeerNetwork = (
  getSyncService: (
    envId: EnvironmentId,
  ) => SkillSyncService.SkillSyncService["Service"] | undefined,
  hostToEnv: ReadonlyMap<string, EnvironmentId>,
  hooks?: {
    readonly onSyncPost?: (input: {
      readonly targetEnv: EnvironmentId;
      readonly sourceEnv: EnvironmentId | undefined;
      readonly payload: SkillSyncPayload;
    }) => void;
    readonly onSyncPostComplete?: (input: {
      readonly targetEnv: EnvironmentId;
      readonly sourceEnv: EnvironmentId | undefined;
      readonly payload: SkillSyncPayload;
      readonly result: SkillSyncResult;
    }) => Effect.Effect<void>;
    readonly onBlobGet?: (input: {
      readonly targetEnv: EnvironmentId;
      readonly sourceEnv: EnvironmentId | undefined;
      readonly skillId: SkillId;
      readonly digest: string;
    }) => Effect.Effect<Response | undefined>;
    readonly customOriginHandler?: (
      request: HttpClientRequest.HttpClientRequest,
      url: URL,
    ) => Effect.Effect<HttpClientResponse.HttpClientResponse | undefined>;
  },
): HttpClient.HttpClient =>
  HttpClient.make((request, url) =>
    Effect.gen(function* () {
      if (hooks?.customOriginHandler !== undefined) {
        const custom = yield* hooks.customOriginHandler(request, url);
        if (custom !== undefined) return custom;
      }
      const targetEnv = hostToEnv.get(url.origin);
      const targetService = targetEnv !== undefined ? getSyncService(targetEnv) : undefined;
      if (targetEnv === undefined || targetService === undefined) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({ _tag: "EnvironmentHttpNotFoundError", message: "Not found" }),
            {
              status: 404,
              headers: { "content-type": "application/json" },
            },
          ),
        );
      }

      const rawSource = request.headers["x-t3-source-environment-id"];
      const sourceEnv =
        typeof rawSource === "string" && rawSource.trim().length > 0
          ? EnvironmentId.make(rawSource.trim())
          : undefined;
      if (sourceEnv === undefined) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              _tag: "EnvironmentHttpForbiddenError",
              message: "Missing x-t3-source-environment-id header.",
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
        );
      }

      if (request.method === "POST" && url.pathname === "/peer/skills/sync") {
        const rawBody =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        const payload = JSON.parse(rawBody) as SkillSyncPayload;
        hooks?.onSyncPost?.({ targetEnv, sourceEnv, payload });
        const syncResponse = yield* targetService.handlePeerSync(payload, sourceEnv).pipe(
          Effect.flatMap((result) =>
            (hooks?.onSyncPostComplete !== undefined
              ? hooks.onSyncPostComplete({ targetEnv, sourceEnv, payload, result })
              : Effect.void
            ).pipe(
              Effect.as(
                new Response(JSON.stringify(result), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            ),
          ),
          Effect.catchTags({
            EnvironmentHttpForbiddenError: (error) =>
              Effect.succeed(
                new Response(
                  JSON.stringify({
                    _tag: "EnvironmentHttpForbiddenError",
                    message: error.message,
                  }),
                  { status: 403, headers: { "content-type": "application/json" } },
                ),
              ),
            SkillManagerError: (error) =>
              Effect.succeed(
                new Response(
                  JSON.stringify({
                    _tag: "EnvironmentHttpInternalServerError",
                    message: error.message,
                  }),
                  { status: 500, headers: { "content-type": "application/json" } },
                ),
              ),
          }),
        );
        return HttpClientResponse.fromWeb(request, syncResponse);
      }

      const blobMatch = /^\/peer\/skills\/blob\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (request.method === "GET" && blobMatch !== null) {
        const skillId = SkillId.make(blobMatch[1]!);
        const digest = blobMatch[2]!;
        if (hooks?.onBlobGet !== undefined) {
          const override = yield* hooks.onBlobGet({ targetEnv, sourceEnv, skillId, digest });
          if (override !== undefined) {
            return HttpClientResponse.fromWeb(request, override);
          }
        }
        const served = yield* targetService.serveBlobForPeer(skillId, digest, sourceEnv).pipe(
          Effect.map(
            (bytes) =>
              new Response(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
                status: 200,
                headers: {
                  "content-type": "application/octet-stream",
                  "cache-control": "no-store",
                },
              }),
          ),
          Effect.catchTags({
            SkillBlobForbiddenError: (error) =>
              Effect.succeed(
                new Response(
                  JSON.stringify({
                    _tag: "EnvironmentHttpForbiddenError",
                    message: error.message,
                  }),
                  { status: 403, headers: { "content-type": "application/json" } },
                ),
              ),
            SkillBlobNotFoundError: (error) =>
              Effect.succeed(
                new Response(
                  JSON.stringify({
                    _tag: "EnvironmentHttpNotFoundError",
                    message: error.message,
                  }),
                  { status: 404, headers: { "content-type": "application/json" } },
                ),
              ),
            SkillManagerError: (error) =>
              Effect.succeed(
                new Response(
                  JSON.stringify({
                    _tag: "EnvironmentHttpInternalServerError",
                    message: error.message,
                  }),
                  { status: 500, headers: { "content-type": "application/json" } },
                ),
              ),
          }),
        );
        return HttpClientResponse.fromWeb(request, served);
      }

      return HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({ _tag: "EnvironmentHttpNotFoundError", message: "Not found" }),
          {
            status: 404,
            headers: { "content-type": "application/json" },
          },
        ),
      );
    }),
  );

describe("SkillSyncService & SkillBlobTransfer", () => {
  it.effect(
    "enforces propagation non-leakage, peer route trust, mandatory source header, and 403/404/no-store gates over real Peer HTTP",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          expect(isPeerRoute("POST", "/peer/skills/sync")).toBe(true);
          expect(isPeerRoute("POST", "/api/ssh-bridge/bridge1234/peer/skills/sync")).toBe(true);
          expect(isPeerRoute("GET", "/peer/skills/blob/skill-1/abc123")).toBe(true);
          expect(
            isPeerRoute("GET", "/api/ssh-bridge/bridge1234/peer/skills/blob/skill-1/abc123"),
          ).toBe(true);
          expect(isPeerRoute("GET", "/peer/skills/blob/skill-1/abc123?foo=bar")).toBe(false);
          expect(isPeerRoute("GET", "/peer/skills/blob/../etc/passwd")).toBe(false);
          expect(peerRequestHeaders).toContain("x-t3-source-environment-id");

          const envA = EnvironmentId.make("env-http-a");
          const envB = EnvironmentId.make("env-http-b");
          const envC = EnvironmentId.make("env-http-c");
          const nodeA = yield* makeSkillNode(envA);

          const localSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("local-secret"),
            name: "local-secret",
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          const selectedBSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("selected-b"),
            name: "selected-b",
            propagation: { mode: "selected-environments", environmentIds: [envA, envB] },
          });
          const selectedCSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("selected-c"),
            name: "selected-c",
            propagation: { mode: "selected-environments", environmentIds: [envA, envC] },
          });
          const sharedSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("shared-all"),
            name: "shared-all",
            propagation: { mode: "trusted-all" },
          });

          const peerLinksA = makePeerLinksStub([]);
          const syncA = yield* buildSkillSync(
            nodeA,
            peerLinksA,
            HttpClient.make(() => Effect.die("unexpected outbound HTTP from A")),
          );

          const authContext = yield* Layer.build(layerEnvironmentAuth("t3-skill-http-", envA));
          const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
          const layerRoutes = HttpApiBuilder.layer(PeerSkillsHttpApi).pipe(
            Layer.provide(
              PeerHttp.layer.pipe(
                Layer.provide(PeerClientPairing.layerIssuer),
                Layer.provide(Layer.succeed(SkillSyncService.SkillSyncService, syncA)),
              ),
            ),
            Layer.provide(Layer.succeedContext(authContext)),
          );
          yield* HttpRouter.serve(layerRoutes, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(Layer.provide(Layer.succeedContext(authContext)), Layer.fresh, Layer.build);
          const address = (yield* HttpServer.HttpServer).address;
          if (address._tag === "UnixPathAddress") {
            return yield* Effect.die("expected TCP server address");
          }
          const baseUrl = `http://127.0.0.1:${address.port}`;

          const legacyUnboundPeerSession = yield* auth.issueMcpClientSession({
            label: "Link · Legacy Peer",
            access: "full-access",
            peerLink: true,
            client: { deviceType: "bot" },
          });
          const peerBSession = yield* auth.issueMcpClientSession({
            label: "Link · Peer B",
            access: "full-access",
            peerLink: true,
            peerEnvironmentId: envB,
            client: { deviceType: "bot" },
          });
          const peerCSession = yield* auth.issueMcpClientSession({
            label: "Link · Peer C",
            access: "full-access",
            peerLink: true,
            peerEnvironmentId: envC,
            client: { deviceType: "bot" },
          });
          const autoPeerSession = yield* auth.issueMcpClientSession({
            label: "Link · Auto",
            access: "auto",
            peerLink: true,
            peerEnvironmentId: envB,
            client: { deviceType: "bot" },
          });
          const nonLinkSession = yield* auth.issueMcpClientSession({
            label: "Outside agent",
            access: "full-access",
            peerLink: false,
            client: { deviceType: "bot" },
          });

          const postSync = (
            bearer: string | undefined,
            headers: Record<string, string> = {},
            payload: SkillSyncPayload = { definitions: [] },
          ) =>
            HttpClient.execute(
              HttpClientRequest.post(`${baseUrl}/peer/skills/sync`).pipe(
                HttpClientRequest.setHeaders({
                  ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}),
                  ...headers,
                }),
                HttpClientRequest.setBody(
                  HttpBody.text(JSON.stringify(payload), "application/json"),
                ),
              ),
            ).pipe(Effect.provide(FetchHttpClient.layer));

          const getBlob = (
            skillId: string,
            digest: string,
            bearer: string | undefined,
            headers: Record<string, string> = {},
          ) =>
            HttpClient.execute(
              HttpClientRequest.get(`${baseUrl}/peer/skills/blob/${skillId}/${digest}`).pipe(
                HttpClientRequest.setHeaders({
                  ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}),
                  ...headers,
                }),
              ),
            ).pipe(Effect.provide(FetchHttpClient.layer));

          // Auth, origin, and fail-closed x-t3-source-environment-id checks.
          expect((yield* postSync(undefined)).status).toBe(401);
          expect(
            (yield* postSync(autoPeerSession.token, { "x-t3-source-environment-id": envB })).status,
          ).toBe(403);
          expect(
            (yield* postSync(nonLinkSession.token, { "x-t3-source-environment-id": envB })).status,
          ).toBe(403);
          expect(
            (yield* postSync(peerBSession.token, {
              origin: "https://evil.example",
              "x-t3-source-environment-id": envB,
            })).status,
          ).toBe(403);
          expect((yield* postSync(legacyUnboundPeerSession.token)).status).toBe(403);
          expect(
            (yield* postSync(legacyUnboundPeerSession.token, {
              "x-t3-source-environment-id": "   ",
            })).status,
          ).toBe(403);
          // Spoofing the target's own environmentId must be rejected with 403 on both routes and service methods.
          expect(
            (yield* postSync(legacyUnboundPeerSession.token, {
              "x-t3-source-environment-id": envA,
            })).status,
          ).toBe(403);
          expect(
            (yield* getBlob("local-secret", localSkill.digest, legacyUnboundPeerSession.token, {
              "x-t3-source-environment-id": envA,
            })).status,
          ).toBe(403);
          expect(
            (yield* getBlob("shared-all", sharedSkill.digest, legacyUnboundPeerSession.token, {
              "x-t3-source-environment-id": envA,
            })).status,
          ).toBe(403);
          const selfSyncErr = yield* Effect.flip(syncA.handlePeerSync({ definitions: [] }, envA));
          expect(selfSyncErr._tag).toBe("EnvironmentHttpForbiddenError");
          const selfBlobErr = yield* Effect.flip(
            syncA.serveBlobForPeer(localSkill.definition.id, localSkill.digest, envA),
          );
          expect(selfBlobErr._tag).toBe("SkillBlobForbiddenError");

          // Bound Peer C forging x-t3-source-environment-id: envB is strictly rejected with 403 on sync & blob.
          expect(
            (yield* postSync(peerCSession.token, { "x-t3-source-environment-id": envB })).status,
          ).toBe(403);
          expect(
            (yield* getBlob("selected-b", selectedBSkill.digest, peerCSession.token, {
              "x-t3-source-environment-id": envB,
            })).status,
          ).toBe(403);

          // Legacy unbound token fails closed: cannot see or download selected-environments even with header envB/envC,
          // while still allowed to sync and download trusted-all.
          const legacySyncResp = yield* postSync(legacyUnboundPeerSession.token, {
            "x-t3-source-environment-id": envB,
          });
          expect(legacySyncResp.status).toBe(200);
          const legacySyncJson = (yield* legacySyncResp.json) as SkillSyncResult;
          expect(legacySyncJson.snapshot.definitions.map((d) => d.id)).toEqual([
            sharedSkill.definition.id,
          ]);
          expect(
            (yield* getBlob("selected-b", selectedBSkill.digest, legacyUnboundPeerSession.token, {
              "x-t3-source-environment-id": envB,
            })).status,
          ).toBe(403);
          expect(
            (yield* getBlob("selected-c", selectedCSkill.digest, legacyUnboundPeerSession.token, {
              "x-t3-source-environment-id": envC,
            })).status,
          ).toBe(403);
          expect(
            (yield* getBlob("shared-all", sharedSkill.digest, legacyUnboundPeerSession.token, {
              "x-t3-source-environment-id": envB,
            })).status,
          ).toBe(200);

          // Verified Peer B receives shared-all and selected-b (never local-secret or selected-c).
          const syncRespB = yield* postSync(peerBSession.token, {
            "x-t3-source-environment-id": envB,
          });
          expect(syncRespB.status).toBe(200);
          const syncJsonB = (yield* syncRespB.json) as SkillSyncResult;
          expect(syncJsonB.snapshot.definitions.map((d) => d.id).toSorted()).toEqual(
            [selectedBSkill.definition.id, sharedSkill.definition.id].toSorted(),
          );

          // Abnormal peer pushing a foreign local-only definition or unauthorized selected-environments definition
          // must be filtered out inbound and never written to A's skill_definitions.
          const foreignLocalId = SkillId.make("foreign-local-poison");
          const foreignSelectedId = SkillId.make("foreign-selected-poison");
          const poisonClock = { physicalMs: 1_700_000_999_000, logical: 0, environmentId: envB };
          const poisonResp = yield* postSync(
            peerBSession.token,
            { "x-t3-source-environment-id": envB },
            {
              definitions: [
                {
                  ...sharedSkill.definition,
                  id: foreignLocalId,
                  propagation: {
                    value: { mode: "local-only", originEnvironmentId: envB },
                    clock: poisonClock,
                  },
                },
                {
                  ...sharedSkill.definition,
                  id: foreignSelectedId,
                  propagation: {
                    value: { mode: "selected-environments", environmentIds: [envB, envC] },
                    clock: poisonClock,
                  },
                },
              ],
            },
          );
          expect(poisonResp.status).toBe(200);
          expect(yield* nodeA.syncStore.getDefinition(foreignLocalId)).toBeNull();
          expect(yield* nodeA.syncStore.getDefinition(foreignSelectedId)).toBeNull();

          // Blob route 403/404/200 checks + cache-control: no-store.
          expect(
            (yield* getBlob("shared-all", sharedSkill.digest, legacyUnboundPeerSession.token))
              .status,
          ).toBe(403);
          expect(
            (yield* getBlob("local-secret", localSkill.digest, peerBSession.token, {
              "x-t3-source-environment-id": envB,
            })).status,
          ).toBe(403);
          expect(
            (yield* getBlob("selected-c", selectedCSkill.digest, peerBSession.token, {
              "x-t3-source-environment-id": envB,
            })).status,
          ).toBe(403);
          expect(
            (yield* getBlob("shared-all", "nonexistent-digest", peerBSession.token, {
              "x-t3-source-environment-id": envB,
            })).status,
          ).toBe(404);

          const blobRespB = yield* getBlob("shared-all", sharedSkill.digest, peerBSession.token, {
            "x-t3-source-environment-id": envB,
          });
          expect(blobRespB.status).toBe(200);
          expect(blobRespB.headers["cache-control"]).toContain("no-store");
          const blobBytes = new Uint8Array(yield* blobRespB.arrayBuffer);
          const decoded = yield* nodeA.blobTransfer.decodeBlob({
            skillId: sharedSkill.definition.id,
            digest: sharedSkill.digest,
            bytes: blobBytes,
          });
          expect(decoded.files.map((f) => f.path)).toEqual(["SKILL.md"]);

          // Authorized Peer C (with bound token) can download selected-c.
          const blobRespC = yield* getBlob(
            "selected-c",
            selectedCSkill.digest,
            peerCSession.token,
            {
              "x-t3-source-environment-id": envC,
            },
          );
          expect(blobRespC.status).toBe(200);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpServer.layerTest),
          ),
        ),
      ),
  );

  it.effect(
    "backs up local-modified edits and removes managed state on propagation revocation via both online gossip and offline pull without leaking local-only skillIds",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-rev-a");
          const envB = EnvironmentId.make("env-rev-b");
          const nodeA = yield* makeSkillNode(envA);
          const nodeB = yield* makeSkillNode(envB);

          const alwaysLocal = yield* nodeA.seedSkill({
            skillId: SkillId.make("always-local"),
            name: "always-local",
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          const onlineShared = yield* nodeA.seedSkill({
            skillId: SkillId.make("shared-online"),
            name: "shared-online",
            body: "Original online skill content",
            propagation: { mode: "trusted-all" },
          });
          const offlineShared = yield* nodeA.seedSkill({
            skillId: SkillId.make("shared-offline"),
            name: "shared-offline",
            body: "Original offline skill content",
            propagation: { mode: "trusted-all" },
          });

          const hostToEnv = new Map<string, EnvironmentId>([
            ["https://env-a.peer", envA],
            ["https://env-b.peer", envB],
          ]);
          const services = new Map<EnvironmentId, SkillSyncService.SkillSyncService["Service"]>();
          const sentToB: Array<SkillSyncPayload> = [];
          const onlineRevocationDelivered = yield* Deferred.make<void>();

          const network = makeInMemoryPeerNetwork((id) => services.get(id), hostToEnv, {
            onSyncPost: ({ targetEnv, payload }) => {
              if (targetEnv === envB) {
                sentToB.push(payload);
              }
            },
            onSyncPostComplete: ({ targetEnv, payload }) =>
              targetEnv === envB &&
              payload.revocations?.some((rev) => rev.skillId === onlineShared.definition.id)
                ? Deferred.succeed(onlineRevocationDelivered, undefined).pipe(Effect.asVoid)
                : Effect.void,
          });

          const syncA = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envA, url: "https://env-a.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, syncA);
          services.set(envB, syncB);

          // Initial sync A -> B and let background materializationWorker automatically materialize both skills.
          yield* syncA.syncWithPeer(envB);
          yield* syncB.drain;

          const stateBAfterSync = yield* nodeB.manager.listSyncedState;
          expect(stateBAfterSync.definitions.map((d) => d.id).toSorted()).toEqual([
            offlineShared.definition.id,
            onlineShared.definition.id,
          ]);
          expect(stateBAfterSync.installations.every((inst) => inst.status === "installed")).toBe(
            true,
          );

          // Path 1 (Online gossip push): user edits external CLI export of shared-online on B.
          yield* nodeB.manager.setCliExport({
            skillId: onlineShared.definition.id,
            targetId: "cli-target",
            enabled: true,
          });
          const exportedSkillMd = path.join(nodeB.cliTargetDir, "shared-online", "SKILL.md");
          yield* fs.writeFileString(
            exportedSkillMd,
            "---\nname: shared-online\ndescription: Skill shared-online\n---\nUser local CLI edit!\n",
          );
          const modifiedStateB = yield* nodeB.manager.listSyncedState;
          expect(
            modifiedStateB.installations.find((i) => i.skillId === onlineShared.definition.id)
              ?.status,
          ).toBe("local-modified");

          // Start A's live gossip worker and tighten shared-online propagation to local-only.
          yield* syncA.start;
          yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: onlineShared.definition.id,
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          yield* Deferred.await(onlineRevocationDelivered);
          // Also tighten an already local-only skill to verify zero leakage to B.
          yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: alwaysLocal.definition.id,
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          // Let peer B finish handling the revocation (already completed synchronously in POST handler).
          const stateBAfterOnlineRevoke = yield* nodeB.manager.listSyncedState;
          expect(
            stateBAfterOnlineRevoke.definitions.some((d) => d.id === onlineShared.definition.id),
          ).toBe(false);
          expect(
            stateBAfterOnlineRevoke.installations.some(
              (i) => i.skillId === onlineShared.definition.id,
            ),
          ).toBe(false);
          expect(yield* fs.exists(path.join(nodeB.cliTargetDir, "shared-online"))).toBe(false);
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "versions", onlineShared.definition.id),
            ),
          ).toBe(false);

          // Verify local CLI edit was backed up before cleanup!
          const onlineBackupRoot = path.join(
            nodeB.stateDir,
            "skills",
            "backups",
            "revoked",
            onlineShared.definition.id,
          );
          const onlineBackupEntries = yield* fs.readDirectory(onlineBackupRoot);
          expect(onlineBackupEntries.length).toBeGreaterThanOrEqual(1);
          const backedUpCliText = yield* fs.readFileString(
            path.join(onlineBackupRoot, onlineBackupEntries[0]!, "SKILL.md"),
          );
          expect(backedUpCliText).toContain("User local CLI edit!");

          // Path 2 (Offline reconnect pull): create a local draft modification on B for shared-offline.
          const draftStage = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-draft-" });
          yield* fs.writeFileString(
            path.join(draftStage, "SKILL.md"),
            "---\nname: shared-offline\ndescription: Skill shared-offline\n---\nUser offline local draft!\n",
          );
          const draftPkg = yield* nodeB.packages.inspect(draftStage);
          const draftVersionDir = path.join(
            nodeB.stateDir,
            "skills",
            "versions",
            offlineShared.definition.id,
            draftPkg.digest,
          );
          yield* fs.makeDirectory(path.dirname(draftVersionDir), { recursive: true });
          yield* nodeB.packages.inspect(draftStage, draftVersionDir);
          const offlineInstBefore = yield* nodeB.syncStore.getInstallation(
            offlineShared.definition.id,
          );
          expect(offlineInstBefore).not.toBeNull();
          yield* nodeB.syncStore.saveInstallation({
            ...offlineInstBefore!,
            actualDigest: draftPkg.digest,
            status: "local-modified",
          });

          // Tighten shared-offline on A while B is offline, then rebuild A's sync service fresh
          // (simulating restart with empty in-memory pendingRevocationsByPeer).
          services.delete(envB);
          yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: offlineShared.definition.id,
            propagation: { mode: "selected-environments", environmentIds: [envA] },
          });
          const restartedSyncA = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, restartedSyncA);
          services.set(envB, syncB);

          // B reconnects and pulls from A -> A returns offline revocation for shared-offline ONLY.
          const directResponse = yield* restartedSyncA.handlePeerSync(
            {
              definitions: yield* nodeB.syncStore.listDefinitions,
            },
            envB,
          );
          expect(directResponse.snapshot.revocations?.map((r) => r.skillId)).toEqual([
            offlineShared.definition.id,
          ]);
          expect(
            directResponse.snapshot.revocations?.some(
              (r) => r.skillId === alwaysLocal.definition.id,
            ),
          ).toBe(false);

          // Now run full syncB.syncWithPeer(envA) so B applies the offline revocation.
          yield* syncB.syncWithPeer(envA);
          const stateBAfterOfflineRevoke = yield* nodeB.manager.listSyncedState;
          expect(stateBAfterOfflineRevoke.definitions).toEqual([]);
          expect(stateBAfterOfflineRevoke.installations).toEqual([]);
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "versions", offlineShared.definition.id),
            ),
          ).toBe(false);

          const offlineBackupRoot = path.join(
            nodeB.stateDir,
            "skills",
            "backups",
            "revoked",
            offlineShared.definition.id,
          );
          const offlineBackupEntries = yield* fs.readDirectory(offlineBackupRoot);
          expect(offlineBackupEntries.length).toBeGreaterThanOrEqual(1);
          const backedUpDraftText = yield* fs.readFileString(
            path.join(offlineBackupRoot, offlineBackupEntries[0]!, "SKILL.md"),
          );
          expect(backedUpDraftText).toContain("User offline local draft!");

          // Path 3 (Symmetric offline revocation when restarted A initiates syncWithPeer(B)):
          const symShared = yield* nodeA.seedSkill({
            skillId: SkillId.make("shared-sym-offline"),
            name: "shared-sym-offline",
            body: "Shared symmetric skill",
            propagation: { mode: "trusted-all" },
          });
          yield* restartedSyncA.syncWithPeer(envB);
          yield* syncB.drain;
          expect((yield* nodeB.syncStore.getDefinition(symShared.definition.id))?.id).toBe(
            symShared.definition.id,
          );

          // Tighten on A while B is offline, restart A fresh (no pendingRevocationsByPeer),
          // and have A initiate syncWithPeer(envB): follow-up push must still revoke B!
          yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: symShared.definition.id,
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          const restartedSyncA2 = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, restartedSyncA2);
          yield* restartedSyncA2.syncWithPeer(envB);
          expect(yield* nodeB.syncStore.getDefinition(symShared.definition.id)).toBeNull();
          expect(yield* nodeB.syncStore.getInstallation(symShared.definition.id)).toBeNull();

          // Verify always-local was NEVER leaked in any wire payload sent to B.
          for (const payload of sentToB) {
            expect(payload.definitions.some((d) => d.id === alwaysLocal.definition.id)).toBe(false);
            expect(
              (payload.revocations ?? []).some((r) => r.skillId === alwaysLocal.definition.id),
            ).toBe(false);
          }
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "follows strict lazy materialization priority (out-of-scope skip, local hit, upstream match, upstream drift -> peer fallback) and rejects tampered/bomb blobs with staging cleanup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-mat-a");
          const envB = EnvironmentId.make("env-mat-b");
          const envBad = EnvironmentId.make("env-mat-bad");

          const upstreamFixtures = new Map<string, string>();
          let upstreamFetchCalls = 0;

          const nodeA = yield* makeSkillNode(envA);
          const nodeB = yield* makeSkillNode(envB, {
            packagesWrapper: (real) => ({
              ...real,
              fetch: (input) =>
                Effect.gen(function* () {
                  upstreamFetchCalls += 1;
                  const fixtureDir = upstreamFixtures.get(input.locator);
                  if (fixtureDir === undefined) {
                    return yield* real.fetch(input);
                  }
                  const dest = path.join(input.staging, "package");
                  return yield* real.inspect(fixtureDir, dest);
                }),
            }),
          });

          // 1. Out-of-scope skill (only scoped to envA) -> B stays not-in-scope, zero blob fetch.
          const outOfScope = yield* nodeA.seedSkill({
            skillId: SkillId.make("out-of-scope"),
            name: "out-of-scope",
            propagation: { mode: "trusted-all" },
            scope: {
              environments: { mode: "selected", ids: [envA] },
              tags: { mode: "all" },
            },
          });

          // 2. Local-hit skill -> pre-populated in B's versions/ disk -> zero upstream/peer fetches.
          const localHit = yield* nodeA.seedSkill({
            skillId: SkillId.make("local-hit"),
            name: "local-hit",
            body: "Already cached locally on B",
            propagation: { mode: "trusted-all" },
          });

          // 3. Portable upstream exact match -> B pulls from upstream directly, zero peer blob GET.
          const upstreamMatch = yield* nodeA.seedSkill({
            skillId: SkillId.make("upstream-match"),
            name: "upstream-match",
            body: "Exact upstream version 1.0",
            propagation: { mode: "trusted-all" },
            source: {
              kind: "skills",
              sourceId: "community",
              locator: "fixture/upstream-match",
              requestedSkill: "upstream-match",
              registry: "https://registry.npmjs.org",
            },
          });
          upstreamFixtures.set("fixture/upstream-match", upstreamMatch.versionDir);

          // 4. Portable upstream drifted (digest mismatch) -> falls back to Peer A direct transfer!
          const upstreamDrifted = yield* nodeA.seedSkill({
            skillId: SkillId.make("upstream-drifted"),
            name: "upstream-drifted",
            body: "Pinned version 1.0 on Peer A",
            propagation: { mode: "trusted-all" },
            source: {
              kind: "skills",
              sourceId: "community",
              locator: "fixture/upstream-drifted",
              requestedSkill: "upstream-drifted",
              registry: "https://registry.npmjs.org",
            },
          });
          const driftedDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-drifted-upstream-" });
          yield* fs.writeFileString(
            path.join(driftedDir, "SKILL.md"),
            "---\nname: upstream-drifted\ndescription: Skill upstream-drifted\n---\nDrifted version 2.0 on upstream!\n",
          );
          upstreamFixtures.set("fixture/upstream-drifted", driftedDir);

          // 5. Waiting-transfer skill when all peers fail (for Client Bridge handoff).
          const unreachableSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("bridge-fallback"),
            name: "bridge-fallback",
            body: "Missing from Peer A blob store",
            propagation: { mode: "trusted-all" },
          });

          // Pre-seed local-hit version on B before syncing definitions.
          const bLocalHitDir = path.join(
            nodeB.stateDir,
            "skills",
            "versions",
            localHit.definition.id,
            localHit.digest,
          );
          yield* fs.makeDirectory(path.dirname(bLocalHitDir), { recursive: true });
          yield* nodeB.packages.inspect(localHit.versionDir, bLocalHitDir);

          // Prepare a tampered blob (valid gzip header with corrupted bytes) and a gzip bomb.
          const validDriftedBlob = yield* nodeA.blobTransfer.encodeBlob({
            skillId: upstreamDrifted.definition.id,
            digest: upstreamDrifted.digest,
          });
          const tamperedBlob = new Uint8Array(validDriftedBlob);
          tamperedBlob[tamperedBlob.length - 1] =
            (tamperedBlob[tamperedBlob.length - 1]! ^ 0xff) & 0xff;
          // 30 MiB of zeros compresses to ~30 KiB: exceeds ARCHIVE_MAX_UNCOMPRESSED_BYTES (~25.5 MiB).
          const gzipBomb = new Uint8Array(
            yield* Effect.promise(() => gzipAsync(new Uint8Array(30 * 1024 * 1024))),
          );

          const blobRequests: Array<{ readonly peer: EnvironmentId; readonly skillId: SkillId }> =
            [];
          const services = new Map<EnvironmentId, SkillSyncService.SkillSyncService["Service"]>();
          const hostToEnv = new Map<string, EnvironmentId>([
            ["https://env-a.peer", envA],
            ["https://env-b.peer", envB],
            ["https://env-bad.peer", envBad],
          ]);

          let badPeerServesBomb = false;
          const network = makeInMemoryPeerNetwork((id) => services.get(id), hostToEnv, {
            onBlobGet: ({ targetEnv, skillId }) =>
              Effect.sync(() => {
                blobRequests.push({ peer: targetEnv, skillId });
                if (targetEnv === envBad) {
                  const body = badPeerServesBomb ? gzipBomb : tamperedBlob;
                  return new Response(Buffer.from(body.buffer, body.byteOffset, body.byteLength), {
                    status: 200,
                    headers: { "content-type": "application/octet-stream" },
                  });
                }
                if (skillId === unreachableSkill.definition.id) {
                  return new Response(
                    JSON.stringify({ _tag: "EnvironmentHttpNotFoundError", message: "Not found" }),
                    { status: 404, headers: { "content-type": "application/json" } },
                  );
                }
                return undefined;
              }),
          });

          const syncA = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          const syncBad = yield* buildSkillSync(nodeA, makePeerLinksStub([]), network);
          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envBad, url: "https://env-bad.peer", capabilities: { skillSync: true } },
              { envId: envA, url: "https://env-a.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, syncA);
          services.set(envBad, syncBad);
          services.set(envB, syncB);

          // Apply definitions from A onto B directly (without auto-running background worker first)
          // so we can assert exact priority & request counts.
          const defsFromA = yield* nodeA.syncStore.listDefinitions;
          yield* nodeB.manager.applyRemoteDefinitions({
            definitions: defsFromA,
            sourcePeerEnvironmentId: envA,
          });

          // Force local-hit installation status to waiting-transfer to verify step 1 activates it locally.
          const localHitInst = yield* nodeB.syncStore.getInstallation(localHit.definition.id);
          yield* nodeB.syncStore.saveInstallation({
            ...localHitInst!,
            installedDigest: null,
            actualDigest: null,
            status: "waiting-transfer",
          });

          // Verify tryMaterializeFromSource directly on drifted upstream returns digest-mismatch without polluting desiredRelease.
          const driftCheck = yield* nodeB.manager.tryMaterializeFromSource({
            skillId: upstreamDrifted.definition.id,
            digest: upstreamDrifted.digest,
          });
          expect(driftCheck).toEqual({ materialized: false, reason: "digest-mismatch" });
          expect(
            (yield* nodeB.syncStore.getDefinition(upstreamDrifted.definition.id))?.desiredRelease
              .value.digest,
          ).toBe(upstreamDrifted.digest);
          expect(
            yield* fs.exists(
              path.join(
                nodeB.stateDir,
                "skills",
                "versions",
                upstreamDrifted.definition.id,
                upstreamDrifted.digest,
              ),
            ),
          ).toBe(false);

          // Run materializeMissingSkills without preferredPeerId so envBad is tried FIRST (tampered blob)
          // and rejected cleanly, then falls back to envA (valid blob)!
          upstreamFetchCalls = 0;
          yield* syncB.materializeMissingSkills();

          const finalStateB = yield* nodeB.manager.listSyncedState;
          const statusOf = (id: SkillId) =>
            finalStateB.installations.find((inst) => inst.skillId === id)?.status;

          expect(statusOf(outOfScope.definition.id)).toBe("not-in-scope");
          expect(statusOf(localHit.definition.id)).toBe("installed");
          expect(statusOf(upstreamMatch.definition.id)).toBe("installed");
          expect(statusOf(upstreamDrifted.definition.id)).toBe("installed");
          expect(statusOf(unreachableSkill.definition.id)).toBe("waiting-transfer");

          // Out-of-scope, local-hit, and upstream-match must NEVER trigger peer blob downloads.
          expect(blobRequests.some((r) => r.skillId === outOfScope.definition.id)).toBe(false);
          expect(blobRequests.some((r) => r.skillId === localHit.definition.id)).toBe(false);
          expect(blobRequests.some((r) => r.skillId === upstreamMatch.definition.id)).toBe(false);
          // Upstream-drifted tried envBad first (tampered -> rejected), then succeeded from envA!
          expect(
            blobRequests
              .filter((r) => r.skillId === upstreamDrifted.definition.id)
              .map((r) => r.peer),
          ).toEqual([envBad, envA]);
          // Upstream fetch ran for upstream-match and upstream-drifted only (not local-hit / out-of-scope).
          expect(upstreamFetchCalls).toBe(2);

          // Verify gzip bomb is explicitly rejected by SkillBlobTransfer and leaves staging clean.
          badPeerServesBomb = true;
          const bombErr = yield* Effect.flip(
            nodeB.blobTransfer.importBlob({
              skillId: unreachableSkill.definition.id,
              digest: unreachableSkill.digest,
              bytes: gzipBomb,
            }),
          );
          expect(bombErr.reason).toBe("invalid-package");
          expect(
            yield* fs.exists(
              path.join(
                nodeB.stateDir,
                "skills",
                "versions",
                unreachableSkill.definition.id,
                unreachableSkill.digest,
              ),
            ),
          ).toBe(false);

          // Verify no leftover temp dirs in staging/ after drift + tamper + bomb rejections.
          const stagingEntries = yield* fs
            .readDirectory(path.join(nodeB.stateDir, "skills", "staging"))
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
          expect(stagingEntries).toEqual([]);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "deduplicates concurrent peer blob downloads and supports bounded 512 KiB chunk read/write with TTL cleanup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-chunk-a");
          const envB = EnvironmentId.make("env-chunk-b");
          const nodeA = yield* makeSkillNode(envA);
          const nodeB = yield* makeSkillNode(envB);

          // Generate > 600 KiB of pseudo-random incompressible bytes so compressed blob spans >= 2 chunks (> 512 KiB).
          const largeBytes = new Uint8Array(650 * 1024);
          let seed = 0x12345678;
          for (let i = 0; i < largeBytes.length; i += 1) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            largeBytes[i] = seed >>> 24;
          }

          const largeSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("large-chunked"),
            name: "large-chunked",
            extraFiles: { "assets/payload.bin": largeBytes },
            propagation: { mode: "trusted-all" },
          });

          // 1. Verify multi-chunk readBlobChunk -> writeBlobChunk round-trip into nodeB.
          const firstChunk = yield* nodeA.blobTransfer.readBlobChunk({
            skillId: largeSkill.definition.id,
            digest: largeSkill.digest,
            chunkIndex: 0,
          });
          expect(firstChunk.totalChunks).toBeGreaterThanOrEqual(2);
          expect(firstChunk.totalBytes).toBeGreaterThan(SKILL_BLOB_CHUNK_BYTES);

          yield* nodeB.manager.applyRemoteDefinitions({
            definitions: [largeSkill.definition],
            sourcePeerEnvironmentId: envA,
          });

          const transferId = "transfer-large-1";
          const res0 = yield* nodeB.blobTransfer.writeBlobChunk({ transferId, chunk: firstChunk });
          expect(res0.completed).toBe(false);
          for (let index = 1; index < firstChunk.totalChunks; index += 1) {
            const chunk = yield* nodeA.blobTransfer.readBlobChunk({
              skillId: largeSkill.definition.id,
              digest: largeSkill.digest,
              chunkIndex: index,
            });
            const res = yield* nodeB.blobTransfer.writeBlobChunk({ transferId, chunk });
            if (index < firstChunk.totalChunks - 1) {
              expect(res.completed).toBe(false);
            } else {
              expect(res.completed).toBe(true);
              if (res.completed) {
                expect(res.importResult.release.digest).toBe(largeSkill.digest);
                expect(res.importResult.installation?.status).toBe("installed");
              }
            }
          }
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", transferId)),
          ).toBe(false);

          // 2. Verify mismatched chunk metadata rejects and cleans up chunk-staging/<transferId>.
          const badTransferId = "transfer-mismatch";
          yield* nodeB.blobTransfer.writeBlobChunk({
            transferId: badTransferId,
            chunk: firstChunk,
          });
          const mismatchErr = yield* Effect.flip(
            nodeB.blobTransfer.writeBlobChunk({
              transferId: badTransferId,
              chunk: {
                ...firstChunk,
                chunkIndex: 1,
                digest: "different-digest",
              },
            }),
          );
          expect(mismatchErr.reason).toBe("invalid-package");
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", badTransferId)),
          ).toBe(false);

          // 3. Verify TTL expiration cleans incomplete chunk staging directories.
          const staleTransferId = "transfer-stale-ttl";
          yield* nodeB.blobTransfer.writeBlobChunk({
            transferId: staleTransferId,
            chunk: firstChunk,
          });
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", staleTransferId)),
          ).toBe(true);
          yield* TestClock.adjust("11 minutes");
          const cleaned = yield* nodeB.blobTransfer.cleanupExpiredTransfers();
          expect(cleaned).toBe(1);
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", staleTransferId)),
          ).toBe(false);

          // 3. Verify single-flight deduplication across concurrent fetchBlobFromPeers calls.
          const dedupSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("dedup-skill"),
            name: "dedup-skill",
            propagation: { mode: "trusted-all" },
          });
          yield* nodeB.manager.applyRemoteDefinitions({
            definitions: [dedupSkill.definition],
            sourcePeerEnvironmentId: envA,
          });

          const gate = yield* Deferred.make<void>();
          const started = yield* Deferred.make<void>();
          let blobFetches = 0;
          const services = new Map<EnvironmentId, SkillSyncService.SkillSyncService["Service"]>();
          const hostToEnv = new Map<string, EnvironmentId>([
            ["https://env-a.peer", envA],
            ["https://env-b.peer", envB],
          ]);
          const network = makeInMemoryPeerNetwork((id) => services.get(id), hostToEnv, {
            onBlobGet: () =>
              Effect.gen(function* () {
                blobFetches += 1;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(gate);
                return undefined;
              }),
          });
          const syncA = yield* buildSkillSync(nodeA, makePeerLinksStub([]), network);
          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envA, url: "https://env-a.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, syncA);
          services.set(envB, syncB);

          const concurrent = yield* Effect.all(
            [
              syncB.fetchBlobFromPeers(dedupSkill.definition.id, dedupSkill.digest, [envA]),
              syncB.fetchBlobFromPeers(dedupSkill.definition.id, dedupSkill.digest, [envA]),
              syncB.fetchBlobFromPeers(dedupSkill.definition.id, dedupSkill.digest, [envA]),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* Deferred.succeed(gate, undefined);
          const outcomes = yield* Fiber.join(concurrent);
          expect(outcomes).toEqual([true, true, true]);
          expect(blobFetches).toBe(1);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "safely skips legacy peers (missing skillSync capability or 404), non-full-access peers, and preserves [3s, 10s, 30s] retry backoff",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envA = EnvironmentId.make("env-compat-a");
          const envReadOnly = EnvironmentId.make("env-compat-ro");
          const envLegacyCap = EnvironmentId.make("env-compat-legacy-cap");
          const envLegacy404 = EnvironmentId.make("env-compat-legacy-404");
          const envUpgraded404 = EnvironmentId.make("env-compat-upgraded-404");
          const nodeA = yield* makeSkillNode(envA);
          yield* nodeA.seedSkill({
            skillId: SkillId.make("compat-skill"),
            name: "compat-skill",
            propagation: { mode: "trusted-all" },
          });

          let httpPosts = 0;
          const recordedErrors: Array<{ readonly peer: EnvironmentId; readonly error: string }> =
            [];
          const http = HttpClient.make((request, _url) =>
            Effect.sync(() => {
              httpPosts += 1;
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ _tag: "EnvironmentHttpNotFoundError", message: "Not found" }),
                  {
                    status: 404,
                    headers: { "content-type": "application/json" },
                  },
                ),
              );
            }),
          );

          const syncA = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub(
              [
                {
                  envId: envReadOnly,
                  url: "https://ro.peer",
                  access: "read-only",
                  capabilities: { skillSync: true },
                },
                {
                  envId: envLegacyCap,
                  url: "https://legacy-cap.peer",
                  capabilities: { repositoryTags: true },
                },
                {
                  envId: envLegacy404,
                  url: "https://legacy-404.peer",
                  // capabilities omitted -> probes route, 404 treated as skipped without error.
                },
                {
                  envId: envUpgraded404,
                  url: "https://upgraded-404.peer",
                  capabilities: { skillSync: true },
                },
              ],
              {
                onError: (peer, error) => recordedErrors.push({ peer, error }),
              },
            ),
            http,
          );

          // 1. Non-full-access peer skipped with zero HTTP calls & zero errors.
          yield* syncA.syncWithPeer(envReadOnly);
          expect(httpPosts).toBe(0);
          expect(recordedErrors).toEqual([]);

          // 2. Peer without capabilities.skillSync skipped with zero HTTP calls & zero errors.
          yield* syncA.syncWithPeer(envLegacyCap);
          expect(httpPosts).toBe(0);
          expect(recordedErrors).toEqual([]);

          // 3. Unknown-capability peer returning 404 is skipped silently with zero recorded errors.
          yield* syncA.syncWithPeer(envLegacy404);
          expect(httpPosts).toBe(1);
          expect(recordedErrors).toEqual([]);

          // 4. Peer advertising skillSync: true returning 404 records a real sync error.
          yield* syncA.syncWithPeer(envUpgraded404);
          expect(httpPosts).toBe(2);
          expect(recordedErrors.length).toBe(1);
          expect(recordedErrors[0]?.peer).toBe(envUpgraded404);

          // 5. Offline peer retry backoff [3s, 10s, 30s] under start().
          const envOffline = EnvironmentId.make("env-offline");
          const attempts = yield* Queue.unbounded<number>();
          let resolveCalls = 0;
          const offlineSync = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([{ envId: envOffline, url: "https://offline.peer" }], {
              resolveOverride: () =>
                Effect.suspend(() => {
                  resolveCalls += 1;
                  return Queue.offer(attempts, resolveCalls).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new PeerLinkError({ reason: "unreachable", message: "peer offline" }),
                      ),
                    ),
                  );
                }),
            }),
            http,
          );
          yield* offlineSync.start;
          expect(yield* Queue.take(attempts)).toBe(1);

          // Trigger local gossip during backoff -> must not reset retry delay back to 3s.
          yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: SkillId.make("compat-skill"),
            description: "Updated 1",
          });
          yield* TestClock.adjust("3 seconds");
          expect(yield* Queue.take(attempts)).toBe(2);

          yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: SkillId.make("compat-skill"),
            description: "Updated 2",
          });
          yield* TestClock.adjust("3 seconds");
          expect(resolveCalls).toBe(2);
          yield* TestClock.adjust("7 seconds");
          expect(yield* Queue.take(attempts)).toBe(3);

          yield* TestClock.adjust("30 seconds");
          expect(yield* Queue.take(attempts)).toBe(4);

          // Budget exhausted; no further retries.
          yield* TestClock.adjust("60 seconds");
          expect(resolveCalls).toBe(4);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "converges concurrent multi-master field-level edits and tombstones bidirectionally without loops",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envA = EnvironmentId.make("env-conv-a");
          const envB = EnvironmentId.make("env-conv-b");
          const nodeA = yield* makeSkillNode(envA);
          const nodeB = yield* makeSkillNode(envB);

          // Seed shared skills Z and W on A, plus distinct skills X (on A) and Y (on B).
          const skillX = yield* nodeA.seedSkill({
            skillId: SkillId.make("skill-x"),
            name: "skill-x",
            propagation: { mode: "trusted-all" },
          });
          const skillZ = yield* nodeA.seedSkill({
            skillId: SkillId.make("skill-z"),
            name: "skill-z",
            description: "Initial Z",
            propagation: { mode: "trusted-all" },
            clockMs: 1_000,
          });
          const skillW = yield* nodeA.seedSkill({
            skillId: SkillId.make("skill-w"),
            name: "skill-w",
            propagation: { mode: "trusted-all" },
            clockMs: 1_000,
          });
          const skillY = yield* nodeB.seedSkill({
            skillId: SkillId.make("skill-y"),
            name: "skill-y",
            propagation: { mode: "trusted-all" },
          });

          let postCount = 0;
          const services = new Map<EnvironmentId, SkillSyncService.SkillSyncService["Service"]>();
          const hostToEnv = new Map<string, EnvironmentId>([
            ["https://env-a.peer", envA],
            ["https://env-b.peer", envB],
          ]);
          const network = makeInMemoryPeerNetwork((id) => services.get(id), hostToEnv, {
            onSyncPost: () => {
              postCount += 1;
            },
          });
          const syncA = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envA, url: "https://env-a.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, syncA);
          services.set(envB, syncB);

          // Initial sync brings all four skills to both nodes.
          yield* syncA.syncWithPeer(envB);
          yield* syncA.drain;
          yield* syncB.drain;

          // Concurrent multi-master edits on different LWW field groups of skillZ + tombstone on skillW.
          yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: skillZ.definition.id,
            description: "Edited on A",
          });
          const tagProd = TagId.make("tag-prod");
          yield* nodeB.manager.updateSkillPolicyOrScope({
            skillId: skillZ.definition.id,
            scope: {
              environments: { mode: "all" },
              tags: { mode: "selected", ids: [tagProd] },
            },
          });

          // Tombstone skillW on A with a newer HLC clock.
          const wDef = (yield* nodeA.syncStore.getDefinition(skillW.definition.id))!;
          const deleteClock = yield* nodeA.syncStore.advanceClock(envA);
          yield* nodeA.syncStore.upsertDefinitions([
            {
              ...wDef,
              deleted: { value: IsoDateTime.make("2026-12-25T12:00:00.000Z"), clock: deleteClock },
            },
          ]);

          // Single bidirectional sync converges both nodes completely.
          yield* syncA.syncWithPeer(envB);
          yield* syncA.drain;
          yield* syncB.drain;

          const defsA = yield* nodeA.syncStore.listDefinitions;
          const defsB = yield* nodeB.syncStore.listDefinitions;
          expect(defsA).toEqual(defsB);
          expect(defsA.map((d) => d.id)).toEqual([
            skillW.definition.id,
            skillX.definition.id,
            skillY.definition.id,
            skillZ.definition.id,
          ]);
          const mergedZ = defsB.find((d) => d.id === skillZ.definition.id)!;
          expect(mergedZ.meta.value.description).toBe("Edited on A");
          expect(mergedZ.scope.value.tags).toEqual({ mode: "selected", ids: [tagProd] });
          const mergedW = defsB.find((d) => d.id === skillW.definition.id)!;
          expect(mergedW.deleted.value).toBe("2026-12-25T12:00:00.000Z");

          // Repeat sync when already converged performs exactly 1 POST (no follow-up loop).
          const postsBeforeRepeat = postCount;
          yield* syncA.syncWithPeer(envB);
          expect(postCount - postsBeforeRepeat).toBe(1);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "aborts oversized (> 25 MiB) streamed peer blob downloads immediately without consuming the rest of the stream or writing to disk",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-oversized-a");
          const envB = EnvironmentId.make("env-oversized-b");
          const nodeA = yield* makeSkillNode(envA);
          const nodeB = yield* makeSkillNode(envB);

          const targetSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("oversized-peer-blob"),
            name: "oversized-peer-blob",
            propagation: { mode: "trusted-all" },
          });
          yield* nodeB.manager.applyRemoteDefinitions({
            definitions: [targetSkill.definition],
            sourcePeerEnvironmentId: envA,
          });

          const totalChunks = 40;
          const chunkSize = 1024 * 1024; // 1 MiB per chunk -> 40 MiB > 25 MiB cap
          let streamedPulls = 0;
          let streamedCancelled = false;
          let declaredPulls = 0;
          let declaredCancelled = false;
          let mode: "chunked-no-length" | "content-length" = "chunked-no-length";

          const http = HttpClient.make((request) =>
            Effect.sync(() => {
              if (mode === "chunked-no-length") {
                const body = new ReadableStream<Uint8Array>({
                  pull(controller) {
                    if (streamedPulls >= totalChunks) {
                      controller.close();
                      return;
                    }
                    streamedPulls += 1;
                    controller.enqueue(new Uint8Array(chunkSize));
                  },
                  cancel() {
                    streamedCancelled = true;
                  },
                });
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(body, {
                    status: 200,
                    headers: { "content-type": "application/octet-stream" },
                  }),
                );
              }
              const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                  declaredPulls += 1;
                  controller.enqueue(new Uint8Array(chunkSize));
                },
                cancel() {
                  declaredCancelled = true;
                },
              });
              return HttpClientResponse.fromWeb(
                request,
                new Response(body, {
                  status: 200,
                  headers: {
                    "content-type": "application/octet-stream",
                    "content-length": String(SKILL_BLOB_MAX_BYTES + 1),
                  },
                }),
              );
            }),
          );

          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envA, url: "https://env-a.peer", capabilities: { skillSync: true } },
            ]),
            http,
          );

          const streamedOk = yield* syncB.fetchBlobFromPeers(
            targetSkill.definition.id,
            targetSkill.digest,
            [envA],
          );
          expect(streamedOk).toBe(false);
          expect(streamedPulls).toBeGreaterThan(25);
          expect(streamedPulls).toBeLessThan(totalChunks);
          expect(streamedCancelled).toBe(true);
          expect(
            yield* fs.exists(
              path.join(
                nodeB.stateDir,
                "skills",
                "versions",
                targetSkill.definition.id,
                targetSkill.digest,
              ),
            ),
          ).toBe(false);
          expect((yield* nodeB.syncStore.getInstallation(targetSkill.definition.id))?.status).toBe(
            "waiting-transfer",
          );

          mode = "content-length";
          const declaredOk = yield* syncB.fetchBlobFromPeers(
            targetSkill.definition.id,
            targetSkill.digest,
            [envA],
          );
          expect(declaredOk).toBe(false);
          expect(declaredPulls).toBe(0);
          expect(declaredCancelled).toBe(true);
          expect(
            yield* fs.exists(
              path.join(
                nodeB.stateDir,
                "skills",
                "versions",
                targetSkill.definition.id,
                targetSkill.digest,
              ),
            ),
          ).toBe(false);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "still revokes an offline peer when a previously shared skill is tightened to local-only and then deleted",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-tighten-del-a");
          const envB = EnvironmentId.make("env-tighten-del-b");
          const nodeA = yield* makeSkillNode(envA);
          const nodeB = yield* makeSkillNode(envB);

          const pullSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("tighten-then-delete-pull"),
            name: "tighten-then-delete-pull",
            propagation: { mode: "trusted-all" },
          });
          const pushSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("tighten-then-delete-push"),
            name: "tighten-then-delete-push",
            propagation: { mode: "trusted-all" },
          });

          const services = new Map<EnvironmentId, SkillSyncService.SkillSyncService["Service"]>();
          const hostToEnv = new Map<string, EnvironmentId>([
            ["https://env-a.peer", envA],
            ["https://env-b.peer", envB],
          ]);
          const network = makeInMemoryPeerNetwork((id) => services.get(id), hostToEnv);

          const syncA = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envA, url: "https://env-a.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, syncA);
          services.set(envB, syncB);

          yield* syncA.syncWithPeer(envB);
          yield* syncB.drain;
          expect((yield* nodeB.syncStore.getDefinition(pullSkill.definition.id))?.id).toBe(
            pullSkill.definition.id,
          );
          expect((yield* nodeB.syncStore.getDefinition(pushSkill.definition.id))?.id).toBe(
            pushSkill.definition.id,
          );

          // B goes offline; A tightens both skills to local-only, then tombstones both.
          services.delete(envB);
          for (const skill of [pullSkill, pushSkill]) {
            yield* nodeA.manager.updateSkillPolicyOrScope({
              skillId: skill.definition.id,
              propagation: { mode: "local-only", originEnvironmentId: envA },
            });
            const tightened = (yield* nodeA.syncStore.getDefinition(skill.definition.id))!;
            const deleteClock = yield* nodeA.syncStore.advanceClock(envA);
            yield* nodeA.syncStore.upsertDefinitions([
              {
                ...tightened,
                deleted: {
                  value: IsoDateTime.make("2026-12-25T13:00:00.000Z"),
                  clock: deleteClock,
                },
              },
            ]);
          }

          // Restart A fresh (no in-memory pendingRevocationsByPeer) and reconnect B.
          const restartedSyncA = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, restartedSyncA);
          services.set(envB, syncB);

          // B initiates pull sync -> receives revocations for both tightened+deleted skills.
          yield* syncB.syncWithPeer(envA);
          for (const skill of [pullSkill, pushSkill]) {
            expect(yield* nodeB.syncStore.getDefinition(skill.definition.id)).toBeNull();
            expect(yield* nodeB.syncStore.getInstallation(skill.definition.id)).toBeNull();
            expect(
              yield* fs.exists(
                path.join(nodeB.stateDir, "skills", "versions", skill.definition.id),
              ),
            ).toBe(false);
          }

          // Also verify symmetric follow-up push when A initiates sync after tighten+delete.
          const symSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("tighten-then-delete-sym"),
            name: "tighten-then-delete-sym",
            propagation: { mode: "trusted-all" },
          });
          yield* restartedSyncA.syncWithPeer(envB);
          yield* syncB.drain;
          expect((yield* nodeB.syncStore.getDefinition(symSkill.definition.id))?.id).toBe(
            symSkill.definition.id,
          );

          yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: symSkill.definition.id,
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          const tightenedSym = (yield* nodeA.syncStore.getDefinition(symSkill.definition.id))!;
          const deleteSymClock = yield* nodeA.syncStore.advanceClock(envA);
          yield* nodeA.syncStore.upsertDefinitions([
            {
              ...tightenedSym,
              deleted: {
                value: IsoDateTime.make("2026-12-25T13:05:00.000Z"),
                clock: deleteSymClock,
              },
            },
          ]);
          const restartedSyncA2 = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, restartedSyncA2);
          yield* restartedSyncA2.syncWithPeer(envB);
          expect(yield* nodeB.syncStore.getDefinition(symSkill.definition.id)).toBeNull();
          expect(yield* nodeB.syncStore.getInstallation(symSkill.definition.id)).toBeNull();
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "silently pre-fetches newer remote versions into versions/ for local-modified skills without overwriting local edits",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-local-mod-a");
          const envB = EnvironmentId.make("env-local-mod-b");
          const nodeA = yield* makeSkillNode(envA);
          const nodeB = yield* makeSkillNode(envB);

          const v1 = yield* nodeA.seedSkill({
            skillId: SkillId.make("prefetch-local-mod"),
            name: "prefetch-local-mod",
            body: "Version 1 content",
            propagation: { mode: "trusted-all" },
          });

          let blobGets = 0;
          const services = new Map<EnvironmentId, SkillSyncService.SkillSyncService["Service"]>();
          const hostToEnv = new Map<string, EnvironmentId>([
            ["https://env-a.peer", envA],
            ["https://env-b.peer", envB],
          ]);
          const network = makeInMemoryPeerNetwork((id) => services.get(id), hostToEnv, {
            onBlobGet: () =>
              Effect.sync(() => {
                blobGets += 1;
                return undefined;
              }),
          });
          const syncA = yield* buildSkillSync(
            nodeA,
            makePeerLinksStub([
              { envId: envB, url: "https://env-b.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envA, url: "https://env-a.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, syncA);
          services.set(envB, syncB);

          yield* syncA.syncWithPeer(envB);
          yield* syncB.drain;

          // User exports and locally edits the skill on B -> local-modified.
          yield* nodeB.manager.setCliExport({
            skillId: v1.definition.id,
            targetId: "cli-target",
            enabled: true,
          });
          const exportedSkillMd = path.join(nodeB.cliTargetDir, "prefetch-local-mod", "SKILL.md");
          const localEditText =
            "---\nname: prefetch-local-mod\ndescription: Skill prefetch-local-mod\n---\nLocal user edit kept intact!\n";
          yield* fs.writeFileString(exportedSkillMd, localEditText);
          const instModified = (yield* nodeB.manager.listSyncedState).installations.find(
            (inst) => inst.skillId === v1.definition.id,
          );
          expect(instModified?.status).toBe("local-modified");
          const localDraftDigest = instModified?.actualDigest;

          // Peer A publishes v2 and syncs to B.
          const v2Stage = yield* fs.makeTempDirectoryScoped({ prefix: "t3-local-mod-v2-" });
          yield* fs.writeFileString(
            path.join(v2Stage, "SKILL.md"),
            "---\nname: prefetch-local-mod\ndescription: Skill prefetch-local-mod\n---\nVersion 2 upstream content!\n",
          );
          const v2Inspected = yield* nodeA.packages.inspect(v2Stage);
          const v2VersionDir = path.join(
            nodeA.stateDir,
            "skills",
            "versions",
            v1.definition.id,
            v2Inspected.digest,
          );
          yield* fs.makeDirectory(path.dirname(v2VersionDir), { recursive: true });
          yield* nodeA.packages.inspect(v2Stage, v2VersionDir);
          const v2Clock = yield* nodeA.syncStore.advanceClock(envA);
          yield* nodeA.syncStore.upsertDefinitions([
            {
              ...v1.definition,
              desiredRelease: {
                value: {
                  digest: v2Inspected.digest,
                  baseDigest: v1.digest,
                  changeKind: "manual",
                  updatedByEnvironmentId: envA,
                },
                clock: v2Clock,
              },
            },
          ]);

          blobGets = 0;
          yield* syncA.syncWithPeer(envB);
          yield* syncB.drain;

          expect(blobGets).toBe(1);
          expect(
            yield* fs.exists(
              path.join(
                nodeB.stateDir,
                "skills",
                "versions",
                v1.definition.id,
                v2Inspected.digest,
                "SKILL.md",
              ),
            ),
          ).toBe(true);
          const instAfter = (yield* nodeB.manager.listSyncedState).installations.find(
            (inst) => inst.skillId === v1.definition.id,
          );
          expect(instAfter?.status).toBe("local-modified");
          expect(instAfter?.installedDigest).toBe(v1.digest);
          expect(instAfter?.actualDigest).toBe(localDraftDigest);
          expect(instAfter?.localVersions).toContain(v2Inspected.digest);
          expect(yield* fs.readFileString(exportedSkillMd)).toBe(localEditText);

          // Calling materializeMissingSkills again skips once desiredDigest is already in localVersions.
          yield* syncB.materializeMissingSkills(envA);
          expect(blobGets).toBe(1);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "skips mtskills upstream fetch when meituanIntegrationEnabled is false and falls back to peer blob transfer",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envA = EnvironmentId.make("env-mt-a");
          const envB = EnvironmentId.make("env-mt-b");
          let upstreamFetchCalls = 0;
          const nodeA = yield* makeSkillNode(envA);
          const nodeB = yield* makeSkillNode(envB, {
            meituanIntegrationEnabled: false,
            packagesWrapper: (real) => ({
              ...real,
              fetch: (input) =>
                Effect.suspend(() => {
                  upstreamFetchCalls += 1;
                  return real.fetch(input);
                }),
            }),
          });

          // Even if the meituan source is enabled in catalog, meituanIntegrationEnabled=false must gate it.
          yield* nodeB.manager.mutate({
            type: "source.save",
            source: {
              id: "meituan",
              label: "Meituan Skills",
              kind: "mtskills",
              enabled: true,
              executable: "mtskills",
              registry: "http://r.npm.sankuai.com",
            },
          });
          yield* nodeB.manager.drain;

          const mtSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("mtskills-gated"),
            name: "mtskills-gated",
            body: "Meituan source skill shared explicitly",
            propagation: { mode: "trusted-all" },
            source: {
              kind: "mtskills",
              sourceId: "meituan",
              locator: "corp/mtskills-gated",
              requestedSkill: "mtskills-gated",
              registry: "http://r.npm.sankuai.com",
            },
          });

          yield* nodeB.manager.applyRemoteDefinitions({
            definitions: [mtSkill.definition],
            sourcePeerEnvironmentId: envA,
          });

          const sourceOutcome = yield* nodeB.manager.tryMaterializeFromSource({
            skillId: mtSkill.definition.id,
            digest: mtSkill.digest,
          });
          expect(sourceOutcome).toEqual({
            materialized: false,
            reason: "source-unavailable",
          });
          expect(upstreamFetchCalls).toBe(0);

          let peerBlobFetches = 0;
          const services = new Map<EnvironmentId, SkillSyncService.SkillSyncService["Service"]>();
          const hostToEnv = new Map<string, EnvironmentId>([
            ["https://env-a.peer", envA],
            ["https://env-b.peer", envB],
          ]);
          const network = makeInMemoryPeerNetwork((id) => services.get(id), hostToEnv, {
            onBlobGet: () =>
              Effect.sync(() => {
                peerBlobFetches += 1;
                return undefined;
              }),
          });
          const syncA = yield* buildSkillSync(nodeA, makePeerLinksStub([]), network);
          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envA, url: "https://env-a.peer", capabilities: { skillSync: true } },
            ]),
            network,
          );
          services.set(envA, syncA);
          services.set(envB, syncB);

          yield* syncB.materializeMissingSkills(envA);
          expect(upstreamFetchCalls).toBe(0);
          expect(peerBlobFetches).toBe(1);
          expect((yield* nodeB.syncStore.getInstallation(mtSkill.definition.id))?.status).toBe(
            "installed",
          );
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "exposes Client Bridge WS RPCs: syncSubscribe initial+live push, syncSummary, syncApply, local-only/deleted blobReadChunk denial, bounded blobWriteChunk + digest/quota cleanup, abortTransfer, and readPackageFile",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-ws-a");
          const envB = EnvironmentId.make("env-ws-b");
          const nodeA = yield* makeSkillNode(envA, { skillSyncBridgeOptIn: true });
          const nodeB = yield* makeSkillNode(envB, { skillSyncBridgeOptIn: true });

          const dummyHttp = HttpClient.make(() => Effect.die("unexpected peer HTTP in WS test"));
          const syncA = yield* buildSkillSync(nodeA, makePeerLinksStub([]), dummyHttp);
          const syncB = yield* buildSkillSync(nodeB, makePeerLinksStub([]), dummyHttp);

          const makeSkillsRpcClient = (
            node: SkillNode,
            syncService: SkillSyncService.SkillSyncService["Service"],
          ) =>
            RpcTest.makeClient(Ws.SkillsWsRpcGroup).pipe(
              Effect.provide(
                Ws.layerSkillsWsRpc.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeedContext(node.context),
                      Layer.succeed(SkillSyncService.SkillSyncService, syncService),
                    ),
                  ),
                  Layer.merge(RpcAuthorization.layer([AuthProvidersManageScope])),
                  Layer.merge(
                    RpcInstrumentation.makeRpcInstrumentationLayer({
                      userAgent: undefined,
                      surface: undefined,
                    }),
                  ),
                ),
              ),
            );

          const clientA = yield* makeSkillsRpcClient(nodeA, syncA);
          const clientB = yield* makeSkillsRpcClient(nodeB, syncB);

          // Seed a local-only skill, a deleted shared skill, and a multi-chunk (> 512 KiB) shared skill on A.
          const localOnly = yield* nodeA.seedSkill({
            skillId: SkillId.make("ws-local-only"),
            name: "ws-local-only",
            body: "Secret local instructions",
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          const deletedSkill = yield* nodeA.seedSkill({
            skillId: SkillId.make("ws-deleted"),
            name: "ws-deleted",
            propagation: { mode: "trusted-all" },
          });
          const deleteClock = yield* nodeA.syncStore.advanceClock(envA);
          yield* nodeA.syncStore.upsertDefinitions([
            {
              ...deletedSkill.definition,
              deleted: {
                value: IsoDateTime.make("2026-12-25T11:00:00.000Z"),
                clock: deleteClock,
              },
            },
          ]);

          const largePayload = new Uint8Array(640 * 1024);
          let prng = 0xabcdef01;
          for (let i = 0; i < largePayload.length; i += 1) {
            prng = (Math.imul(prng, 1664525) + 1013904223) >>> 0;
            largePayload[i] = prng >>> 24;
          }
          const shared = yield* nodeA.seedSkill({
            skillId: SkillId.make("ws-shared-large"),
            name: "ws-shared-large",
            body: "Line1\nLine2\nLine3",
            extraFiles: { "assets/blob.bin": largePayload, "references/guide.md": "Guide text" },
            propagation: { mode: "trusted-all" },
          });

          // 1. skills.syncSummary returns environmentId, non-local-only items, and skillSyncBridgeOptIn.
          const summaryA = yield* clientA[WS_METHODS.skillsSyncSummary]({});
          expect(summaryA.environmentId).toBe(envA);
          expect(summaryA.skillSyncBridgeOptIn).toBe(true);
          expect(summaryA.items.map((item) => item.skillId)).toContain(shared.definition.id);
          expect(summaryA.items.map((item) => item.skillId)).toContain(deletedSkill.definition.id);
          expect(summaryA.items.map((item) => item.skillId)).not.toContain(localOnly.definition.id);
          const summaryB = yield* clientB[WS_METHODS.skillsSyncSummary]({});
          expect(summaryB.environmentId).toBe(envB);
          expect(summaryB.skillSyncBridgeOptIn).toBe(true);

          // 2. skills.blobReadChunk rejects local-only, deleted, unknown, and out-of-range chunk indices.
          const outOfRangeReadErr = yield* Effect.flip(
            nodeA.blobTransfer.readBlobChunk({
              skillId: localOnly.definition.id,
              digest: localOnly.digest,
              chunkIndex: SKILL_BLOB_MAX_CHUNKS,
            }),
          );
          expect(outOfRangeReadErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "invalid-package",
          });
          const localOnlyReadErr = yield* Effect.flip(
            clientA[WS_METHODS.skillsBlobReadChunk]({
              skillId: localOnly.definition.id,
              digest: localOnly.digest,
              chunkIndex: 0,
            }),
          );
          expect(localOnlyReadErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "conflict",
          });

          const deletedReadErr = yield* Effect.flip(
            clientA[WS_METHODS.skillsBlobReadChunk]({
              skillId: deletedSkill.definition.id,
              digest: deletedSkill.digest,
              chunkIndex: 0,
            }),
          );
          expect(deletedReadErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "not-found",
          });

          const unknownReadErr = yield* Effect.flip(
            clientA[WS_METHODS.skillsBlobReadChunk]({
              skillId: SkillId.make("ws-missing-skill"),
              digest: "digest-x",
              chunkIndex: 0,
            }),
          );
          expect(unknownReadErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "not-found",
          });

          // Local-only skills CAN still be previewed via skills.readPackageFile, while path traversal is blocked.
          const localPreview = yield* clientA[WS_METHODS.skillsReadPackageFile]({
            skillId: localOnly.definition.id,
            file: "SKILL.md",
          });
          expect(localPreview.text).toContain("Secret local instructions");
          const traversalErr = yield* Effect.flip(
            clientA[WS_METHODS.skillsReadPackageFile]({
              skillId: shared.definition.id,
              file: "../escape.md",
            }),
          );
          expect(traversalErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "invalid-package",
          });

          // 3. skills.syncSubscribe emits initial snapshot immediately and live updates on subsequent mutations.
          const subFiber = yield* clientB[WS_METHODS.skillsSyncSubscribe]({}).pipe(
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          // 4. skills.syncApply rejects self-loop sourceEnvironmentId, merges remote definitions, and pushes live update.
          const selfLoopErr = yield* Effect.flip(
            clientB[WS_METHODS.skillsSyncApply]({
              definitions: [shared.definition],
              sourceEnvironmentId: envB,
            }),
          );
          expect(selfLoopErr).toMatchObject({ _tag: "SkillManagerError", reason: "conflict" });

          const appliedOnB = yield* clientB[WS_METHODS.skillsSyncApply]({
            definitions: [shared.definition],
            sourceEnvironmentId: envA,
            sourceBridgeOptedIn: true,
          });
          yield* syncB.drain;
          expect(appliedOnB.changed.definitions.map((def) => def.id)).toEqual([
            shared.definition.id,
          ]);
          expect(appliedOnB.snapshot.definitions.map((def) => def.id)).toEqual([
            shared.definition.id,
          ]);
          expect(appliedOnB.conflicts).toEqual([]);
          expect(appliedOnB.revokedSkillIds).toEqual([]);

          const subFrames = Array.from(yield* Fiber.join(subFiber));
          expect(subFrames).toHaveLength(2);
          expect(subFrames[0]?.environmentId).toBe(envB);
          expect(subFrames[0]?.definitions).toEqual([]);
          expect(subFrames[1]?.definitions.map((def) => def.id)).toEqual([shared.definition.id]);

          // 5. Multi-chunk 512 KiB blobReadChunk (A) -> blobWriteChunk (B) round-trip installs package on B.
          const chunk0 = yield* clientA[WS_METHODS.skillsBlobReadChunk]({
            skillId: shared.definition.id,
            digest: shared.digest,
            chunkIndex: 0,
          });
          expect(chunk0.totalChunks).toBeGreaterThanOrEqual(2);
          expect(chunk0.totalBytes).toBeGreaterThan(SKILL_BLOB_CHUNK_BYTES);

          const okTransferId = "ws-transfer-ok";
          const write0 = yield* clientB[WS_METHODS.skillsBlobWriteChunk]({
            transferId: okTransferId,
            chunk: chunk0,
          });
          expect(write0).toEqual({
            completed: false,
            receivedChunks: 1,
            totalChunks: chunk0.totalChunks,
          });
          for (let index = 1; index < chunk0.totalChunks; index += 1) {
            const chunk = yield* clientA[WS_METHODS.skillsBlobReadChunk]({
              skillId: shared.definition.id,
              digest: shared.digest,
              chunkIndex: index,
            });
            const writeRes = yield* clientB[WS_METHODS.skillsBlobWriteChunk]({
              transferId: okTransferId,
              chunk,
            });
            if (index === chunk0.totalChunks - 1) {
              expect(writeRes).toEqual({
                completed: true,
                receivedChunks: chunk0.totalChunks,
                totalChunks: chunk0.totalChunks,
                installedDigest: shared.digest,
              });
            }
          }
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", okTransferId)),
          ).toBe(false);

          // 6. Valid archive with wrong expected digest fails SkillPackages.inspect digest verification and cleans staging.
          const digester = yield* Digest.Digest;
          const badDigestTransferId = "ws-transfer-bad-digest";
          const forgedDigest = "forged-digest-mismatch";
          const forgedBodyBytes = new TextEncoder().encode(
            "---\nname: ws-shared-large\ndescription: Forged\n---\nBody\n",
          );
          const forgedBodySha256 = Hex.encode(
            yield* digester.digest(Digest.sha256, forgedBodyBytes).pipe(Effect.orDie),
          );
          const forgedHeader = JSON.stringify({
            version: 1,
            skillId: shared.definition.id,
            digest: forgedDigest,
            files: [
              {
                path: "SKILL.md",
                mode: 0o644,
                size: forgedBodyBytes.byteLength,
                sha256: forgedBodySha256,
              },
            ],
          });
          const forgedHeaderBytes = new TextEncoder().encode(forgedHeader);
          const forgedFramed = new Uint8Array(
            9 + forgedHeaderBytes.byteLength + forgedBodyBytes.byteLength,
          );
          forgedFramed.set([0x54, 0x33, 0x53, 0x42, 1], 0);
          new DataView(forgedFramed.buffer).setUint32(5, forgedHeaderBytes.byteLength, false);
          forgedFramed.set(forgedHeaderBytes, 9);
          forgedFramed.set(forgedBodyBytes, 9 + forgedHeaderBytes.byteLength);
          const forgedGz = new Uint8Array(yield* Effect.promise(() => gzipAsync(forgedFramed)));
          const badDigestErr = yield* Effect.flip(
            clientB[WS_METHODS.skillsBlobWriteChunk]({
              transferId: badDigestTransferId,
              chunk: {
                skillId: shared.definition.id,
                digest: forgedDigest,
                chunkIndex: 0,
                totalChunks: 1,
                totalBytes: forgedGz.byteLength,
                dataBase64: Base64.encode(forgedGz),
              },
            }),
          );
          expect(badDigestErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "invalid-package",
          });
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "chunk-staging", badDigestTransferId),
            ),
          ).toBe(false);
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "versions", shared.definition.id, forgedDigest),
            ),
          ).toBe(false);

          // 7. WS RPC abnormal chunk cleanup: metadata mismatch, invalid base64, 25 MiB cross-transfer quota, and path-traversal transferId.
          const digestMismatchTxId = "ws-transfer-meta-digest";
          yield* clientB[WS_METHODS.skillsBlobWriteChunk]({
            transferId: digestMismatchTxId,
            chunk: chunk0,
          });
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "chunk-staging", digestMismatchTxId),
            ),
          ).toBe(true);
          const digestMismatchErr = yield* Effect.flip(
            clientB[WS_METHODS.skillsBlobWriteChunk]({
              transferId: digestMismatchTxId,
              chunk: {
                ...chunk0,
                chunkIndex: 1,
                digest: "different-digest",
              },
            }),
          );
          expect(digestMismatchErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "invalid-package",
          });
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "chunk-staging", digestMismatchTxId),
            ),
          ).toBe(false);

          const bytesMismatchTxId = "ws-transfer-meta-bytes";
          yield* clientB[WS_METHODS.skillsBlobWriteChunk]({
            transferId: bytesMismatchTxId,
            chunk: chunk0,
          });
          const bytesMismatchErr = yield* Effect.flip(
            clientB[WS_METHODS.skillsBlobWriteChunk]({
              transferId: bytesMismatchTxId,
              chunk: {
                ...chunk0,
                chunkIndex: 1,
                totalBytes: chunk0.totalBytes + 1,
              },
            }),
          );
          expect(bytesMismatchErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "invalid-package",
          });
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "chunk-staging", bytesMismatchTxId),
            ),
          ).toBe(false);

          const badBase64TxId = "ws-transfer-bad-base64";
          yield* clientB[WS_METHODS.skillsBlobWriteChunk]({
            transferId: badBase64TxId,
            chunk: chunk0,
          });
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", badBase64TxId)),
          ).toBe(true);
          const badBase64Err = yield* Effect.flip(
            clientB[WS_METHODS.skillsBlobWriteChunk]({
              transferId: badBase64TxId,
              chunk: {
                ...chunk0,
                chunkIndex: 1,
                dataBase64: "!!!not-valid-base64!!!",
              },
            }),
          );
          expect(badBase64Err).toMatchObject({
            _tag: "SkillManagerError",
            reason: "invalid-package",
          });
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", badBase64TxId)),
          ).toBe(false);

          // Cross-transfer 25 MiB quota overflow cleans up only the overflowing transfer and preserves the other active transfer.
          const quotaKeepTxId = "ws-transfer-quota-keep";
          const quotaOverflowTxId = "ws-transfer-quota-overflow";
          const fullChunkBase64 = Base64.encode(new Uint8Array(SKILL_BLOB_CHUNK_BYTES));
          const halfChunkBase64 = Base64.encode(new Uint8Array(SKILL_BLOB_CHUNK_BYTES / 2));
          for (let index = 0; index < SKILL_BLOB_MAX_CHUNKS - 1; index += 1) {
            yield* clientB[WS_METHODS.skillsBlobWriteChunk]({
              transferId: quotaKeepTxId,
              chunk: {
                skillId: shared.definition.id,
                digest: shared.digest,
                chunkIndex: index,
                totalChunks: SKILL_BLOB_MAX_CHUNKS,
                totalBytes: SKILL_BLOB_MAX_BYTES,
                dataBase64: fullChunkBase64,
              },
            });
          }
          yield* clientB[WS_METHODS.skillsBlobWriteChunk]({
            transferId: quotaOverflowTxId,
            chunk: {
              skillId: shared.definition.id,
              digest: shared.digest,
              chunkIndex: 0,
              totalChunks: 2,
              totalBytes: SKILL_BLOB_CHUNK_BYTES + SKILL_BLOB_CHUNK_BYTES / 2,
              dataBase64: halfChunkBase64,
            },
          });
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "chunk-staging", quotaOverflowTxId),
            ),
          ).toBe(true);
          const quotaOverflowErr = yield* Effect.flip(
            clientB[WS_METHODS.skillsBlobWriteChunk]({
              transferId: quotaOverflowTxId,
              chunk: {
                skillId: shared.definition.id,
                digest: shared.digest,
                chunkIndex: 1,
                totalChunks: 2,
                totalBytes: SKILL_BLOB_CHUNK_BYTES + SKILL_BLOB_CHUNK_BYTES / 2,
                dataBase64: fullChunkBase64,
              },
            }),
          );
          expect(quotaOverflowErr).toMatchObject({
            _tag: "SkillManagerError",
            reason: "invalid-package",
          });
          expect(
            yield* fs.exists(
              path.join(nodeB.stateDir, "skills", "chunk-staging", quotaOverflowTxId),
            ),
          ).toBe(false);
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", quotaKeepTxId)),
          ).toBe(true);
          yield* clientB[WS_METHODS.skillsBlobAbortTransfer]({ transferId: quotaKeepTxId });

          // Path-traversal transferId is rejected at contract decode and never removes parent/sibling directories.
          const parentEscapeDir = path.join(nodeB.stateDir, "skills", "escape");
          yield* fs.makeDirectory(parentEscapeDir, { recursive: true });
          const escapeWriteExit = yield* Effect.exit(
            clientB[WS_METHODS.skillsBlobWriteChunk]({
              transferId: "../escape",
              chunk: chunk0,
            }),
          );
          expect(Exit.isFailure(escapeWriteExit)).toBe(true);
          const escapeAbortExit = yield* Effect.exit(
            clientB[WS_METHODS.skillsBlobAbortTransfer]({ transferId: "../escape" }),
          );
          expect(Exit.isFailure(escapeAbortExit)).toBe(true);
          expect(yield* fs.exists(parentEscapeDir)).toBe(true);
          expect(yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging"))).toBe(true);

          // 8. skills.blobAbortTransfer thoroughly removes an in-progress chunk staging directory.
          const abortTransferId = "ws-transfer-abort";
          yield* clientB[WS_METHODS.skillsBlobWriteChunk]({
            transferId: abortTransferId,
            chunk: chunk0,
          });
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", abortTransferId)),
          ).toBe(true);
          yield* clientB[WS_METHODS.skillsBlobAbortTransfer]({ transferId: abortTransferId });
          expect(
            yield* fs.exists(path.join(nodeB.stateDir, "skills", "chunk-staging", abortTransferId)),
          ).toBe(false);

          // 9. skills.updatePolicyOrScope, skills.setCliExport, skills.resolveConflict, and revocation via syncApply.
          const updated = yield* clientB[WS_METHODS.skillsUpdatePolicyOrScope]({
            skillId: shared.definition.id,
            policy: "notify",
            description: "Updated over WS RPC",
          });
          expect(updated.definition.meta.value.policy).toBe("notify");
          expect(updated.definition.meta.value.description).toBe("Updated over WS RPC");

          const exported = yield* clientB[WS_METHODS.skillsSetCliExport]({
            skillId: shared.definition.id,
            targetId: "cli-target",
            enabled: true,
          });
          expect(exported.cliExports.some((entry) => entry.status === "exported")).toBe(true);

          const resolved = yield* clientB[WS_METHODS.skillsResolveConflict]({
            skillId: shared.definition.id,
            resolution: { mode: "accept-remote", digest: shared.digest },
          });
          expect(resolved.installation.installedDigest).toBe(shared.digest);

          const revokeClock = yield* nodeA.syncStore.advanceClock(envA);
          const revoked = yield* clientB[WS_METHODS.skillsSyncApply]({
            definitions: [],
            revocations: [
              {
                skillId: shared.definition.id,
                clock: {
                  ...revokeClock,
                  physicalMs:
                    Math.max(
                      updated.definition.propagation.clock.physicalMs,
                      revokeClock.physicalMs,
                    ) + 1000,
                },
                revokedAt: IsoDateTime.make("2026-12-25T14:00:00.000Z"),
              },
            ],
            sourceEnvironmentId: envA,
            sourceBridgeOptedIn: true,
          });
          expect(revoked.revokedSkillIds).toEqual([shared.definition.id]);
          expect(revoked.snapshot.definitions).toEqual([]);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "enforces applyClientSync propagation gates, skillSyncBridgeOptIn trust, outbound non-leakage, and offline revocation convergence",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const envA = EnvironmentId.make("env-bridge-a");
          const envB = EnvironmentId.make("env-bridge-b");
          const envC = EnvironmentId.make("env-bridge-c");
          const envD = EnvironmentId.make("env-bridge-d");
          const nodeA = yield* makeSkillNode(envA, { skillSyncBridgeOptIn: true });
          const nodeB = yield* makeSkillNode(envB, { skillSyncBridgeOptIn: false });
          const nodeC = yield* makeSkillNode(envC, { skillSyncBridgeOptIn: true });
          const nodeD = yield* makeSkillNode(envD, { skillSyncBridgeOptIn: false });

          const dummyHttp = HttpClient.make(() => Effect.die("unexpected peer HTTP"));
          // B has an auto-access link to A, an expired full-access link to D (neither counts as peerTrusted),
          // and an active full-access link to C.
          const syncA = yield* buildSkillSync(nodeA, makePeerLinksStub([]), dummyHttp);
          const syncB = yield* buildSkillSync(
            nodeB,
            makePeerLinksStub([
              { envId: envA, url: "https://env-a.peer", access: "auto" },
              { envId: envC, url: "https://env-c.peer", access: "full-access" },
              {
                envId: envD,
                url: "https://env-d.peer",
                access: "full-access",
                expiresAt: DateTime.makeUnsafe("1969-12-31T23:59:59.000Z"),
              },
            ]),
            dummyHttp,
          );
          const syncC = yield* buildSkillSync(nodeC, makePeerLinksStub([]), dummyHttp);

          const aLocalOnly = yield* nodeA.seedSkill({
            skillId: SkillId.make("bridge-a-local"),
            name: "bridge-a-local",
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          const aTrustedAll = yield* nodeA.seedSkill({
            skillId: SkillId.make("bridge-a-trusted"),
            name: "bridge-a-trusted",
            propagation: { mode: "trusted-all" },
          });
          const aSelectedB = yield* nodeA.seedSkill({
            skillId: SkillId.make("bridge-a-selected-b"),
            name: "bridge-a-selected-b",
            propagation: { mode: "selected-environments", environmentIds: [envA, envB] },
          });
          const aSelectedCOnly = yield* nodeA.seedSkill({
            skillId: SkillId.make("bridge-a-selected-c"),
            name: "bridge-a-selected-c",
            propagation: { mode: "selected-environments", environmentIds: [envA, envC] },
          });

          const bLocalOnly = yield* nodeB.seedSkill({
            skillId: SkillId.make("bridge-b-local"),
            name: "bridge-b-local",
            propagation: { mode: "local-only", originEnvironmentId: envB },
          });
          const bSelectedCOnly = yield* nodeB.seedSkill({
            skillId: SkillId.make("bridge-b-selected-c"),
            name: "bridge-b-selected-c",
            propagation: { mode: "selected-environments", environmentIds: [envB, envC] },
          });
          const bTrustedAll = yield* nodeB.seedSkill({
            skillId: SkillId.make("bridge-b-trusted"),
            name: "bridge-b-trusted",
            propagation: { mode: "trusted-all" },
          });

          // Summary on B reports opt-in=false and excludes local-only skills.
          const summaryB = yield* syncB.getClientSyncSummary;
          expect(summaryB.environmentId).toBe(envB);
          expect(summaryB.skillSyncBridgeOptIn).toBe(false);
          expect(summaryB.items.map((item) => item.skillId)).not.toContain(
            bLocalOnly.definition.id,
          );
          expect(summaryB.items.map((item) => item.skillId)).toContain(
            bSelectedCOnly.definition.id,
          );

          // Non-opted-in B rejects foreign local-only, trusted-all, and out-of-whitelist skills from auto-access A.
          const applyAToB = yield* syncB.applyClientSync({
            definitions: [
              aLocalOnly.definition,
              aTrustedAll.definition,
              aSelectedB.definition,
              aSelectedCOnly.definition,
            ],
            sourceEnvironmentId: envA,
          });
          yield* syncB.drain;
          expect(yield* nodeB.syncStore.getDefinition(aLocalOnly.definition.id)).toBeNull();
          expect(yield* nodeB.syncStore.getDefinition(aTrustedAll.definition.id)).toBeNull();
          expect(yield* nodeB.syncStore.getDefinition(aSelectedCOnly.definition.id)).toBeNull();
          expect(yield* nodeB.syncStore.getDefinition(aSelectedB.definition.id)).not.toBeNull();
          expect(applyAToB.changed.definitions.map((def) => def.id)).toEqual([
            aSelectedB.definition.id,
          ]);
          expect(applyAToB.snapshot.definitions.map((def) => def.id)).toEqual([
            aSelectedB.definition.id,
          ]);

          // When A declares sourceBridgeOptedIn: true, B's trusted-all is allowed outbound, while local-only & selected-c remain hidden.
          const applyAOptedInToB = yield* syncB.applyClientSync({
            definitions: [],
            sourceEnvironmentId: envA,
            sourceBridgeOptedIn: true,
          });
          expect(applyAOptedInToB.snapshot.definitions.map((def) => def.id)).toEqual([
            aSelectedB.definition.id,
            bTrustedAll.definition.id,
          ]);

          // Omitting sourceEnvironmentId fails closed on local-only and selected-environments (and trusted-all unless opted-in).
          const anonymousNoOptIn = yield* syncB.applyClientSync({ definitions: [] });
          expect(anonymousNoOptIn.snapshot.definitions).toEqual([]);
          const anonymousOptedIn = yield* syncB.applyClientSync({
            definitions: [],
            sourceBridgeOptedIn: true,
          });
          expect(anonymousOptedIn.snapshot.definitions.map((def) => def.id)).toEqual([
            bTrustedAll.definition.id,
          ]);

          // Full-access Peer Link C is trusted even while B has skillSyncBridgeOptIn: false.
          const cTrusted = yield* nodeC.seedSkill({
            skillId: SkillId.make("bridge-c-trusted"),
            name: "bridge-c-trusted",
            propagation: { mode: "trusted-all" },
          });
          const applyCToB = yield* syncB.applyClientSync({
            definitions: [cTrusted.definition],
            sourceEnvironmentId: envC,
          });
          yield* syncB.drain;
          expect(yield* nodeB.syncStore.getDefinition(cTrusted.definition.id)).not.toBeNull();
          expect(applyCToB.snapshot.definitions.map((def) => def.id)).toEqual([
            bSelectedCOnly.definition.id,
            bTrustedAll.definition.id,
            cTrusted.definition.id,
          ]);

          // Existing definition accepts a tombstone to converge deletion even when bridge opt-in is false.
          const deleteClock = yield* nodeC.syncStore.advanceClock(envC);
          const deleteCTrusted: SkillDefinition = {
            ...cTrusted.definition,
            deleted: {
              value: IsoDateTime.make("2026-12-25T15:00:00.000Z"),
              clock: {
                ...deleteClock,
                physicalMs: cTrusted.definition.deleted.clock.physicalMs + 1_000,
              },
            },
          };
          const tombstoneResult = yield* syncB.applyClientSync({
            definitions: [deleteCTrusted],
            sourceEnvironmentId: envA,
            sourceBridgeOptedIn: true,
          });
          expect(
            (yield* nodeB.syncStore.getDefinition(cTrusted.definition.id))?.deleted.value,
          ).toBe("2026-12-25T15:00:00.000Z");
          expect(tombstoneResult.changed.definitions.map((def) => def.id)).toEqual([
            cTrusted.definition.id,
          ]);

          // 2. Offline revocation convergence via skills.syncApply:
          //    A & C both hold sharedTrusted and sharedSelected. While offline, C tightens sharedTrusted
          //    to local-only and removes A from sharedSelected. When A pushes stale definitions to C,
          //    C excludes them from snapshot.definitions and returns revocations in snapshot.revocations.
          const sharedTrusted = yield* nodeC.seedSkill({
            skillId: SkillId.make("bridge-offline-rev-local"),
            name: "bridge-offline-rev-local",
            propagation: { mode: "trusted-all" },
          });
          const sharedSelected = yield* nodeC.seedSkill({
            skillId: SkillId.make("bridge-offline-rev-selected"),
            name: "bridge-offline-rev-selected",
            propagation: { mode: "selected-environments", environmentIds: [envA, envC] },
          });

          // Initial sync from C to A.
          yield* syncA.applyClientSync({
            definitions: [sharedTrusted.definition, sharedSelected.definition],
            sourceEnvironmentId: envC,
            sourceBridgeOptedIn: true,
          });
          yield* syncA.drain;
          expect(yield* nodeA.syncStore.getDefinition(sharedTrusted.definition.id)).not.toBeNull();
          expect(yield* nodeA.syncStore.getDefinition(sharedSelected.definition.id)).not.toBeNull();

          // While offline, C tightens both skills so A is no longer authorized.
          const staleAHeldTrusted = (yield* nodeA.syncStore.getDefinition(
            sharedTrusted.definition.id,
          ))!;
          const staleAHeldSelected = (yield* nodeA.syncStore.getDefinition(
            sharedSelected.definition.id,
          ))!;
          yield* nodeC.manager.updateSkillPolicyOrScope({
            skillId: sharedTrusted.definition.id,
            propagation: { mode: "local-only", originEnvironmentId: envC },
          });
          yield* nodeC.manager.updateSkillPolicyOrScope({
            skillId: sharedSelected.definition.id,
            propagation: { mode: "selected-environments", environmentIds: [envC] },
          });

          const pullFromC = yield* syncC.applyClientSync({
            definitions: [staleAHeldTrusted, staleAHeldSelected],
            sourceEnvironmentId: envA,
            sourceBridgeOptedIn: true,
          });
          expect(pullFromC.snapshot.definitions.map((def) => def.id)).not.toContain(
            sharedTrusted.definition.id,
          );
          expect(pullFromC.snapshot.definitions.map((def) => def.id)).not.toContain(
            sharedSelected.definition.id,
          );
          expect(pullFromC.snapshot.revocations?.map((rev) => rev.skillId)).toEqual([
            sharedTrusted.definition.id,
            sharedSelected.definition.id,
          ]);

          // Client Bridge applies C's returned revocations back on A to converge deletion.
          const convergedOnA = yield* syncA.applyClientSync({
            definitions: pullFromC.snapshot.definitions,
            ...(pullFromC.snapshot.revocations !== undefined
              ? { revocations: pullFromC.snapshot.revocations }
              : {}),
            sourceEnvironmentId: envC,
            sourceBridgeOptedIn: true,
          });
          expect(convergedOnA.revokedSkillIds).toEqual([
            sharedTrusted.definition.id,
            sharedSelected.definition.id,
          ]);
          expect(yield* nodeA.syncStore.getDefinition(sharedTrusted.definition.id)).toBeNull();
          expect(yield* nodeA.syncStore.getDefinition(sharedSelected.definition.id)).toBeNull();

          // 3. Expired full-access Peer Link D is NOT peerTrusted (rejected inbound & outbound),
          //    and un-opted-in callers pushing trusted-all skills NEVER receive destructive revocations.
          const dTrusted = yield* nodeD.seedSkill({
            skillId: SkillId.make("bridge-d-trusted"),
            name: "bridge-d-trusted",
            propagation: { mode: "trusted-all" },
          });
          const expiredPeerApply = yield* syncB.applyClientSync({
            definitions: [dTrusted.definition],
            sourceEnvironmentId: envD,
          });
          expect(yield* nodeB.syncStore.getDefinition(dTrusted.definition.id)).toBeNull();
          expect(expiredPeerApply.snapshot.definitions).toEqual([]);
          expect(expiredPeerApply.snapshot.revocations ?? []).toEqual([]);

          const nonOptedPushToOptedIn = yield* syncA.applyClientSync({
            definitions: [dTrusted.definition],
            sourceEnvironmentId: envD,
            sourceBridgeOptedIn: false,
          });
          expect(yield* nodeA.syncStore.getDefinition(dTrusted.definition.id)).not.toBeNull();
          expect(nonOptedPushToOptedIn.snapshot.definitions.map((def) => def.id)).not.toContain(
            dTrusted.definition.id,
          );
          expect(nonOptedPushToOptedIn.snapshot.revocations ?? []).toEqual([]);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "isolates syncedChanges via syncedRevision and refreshes subscribers on tryActivateLocalVersion !shouldActivate updates",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-rev-iso");
          const node = yield* makeSkillNode(envA);

          const seeded = yield* node.seedSkill({
            skillId: SkillId.make("rev-iso-skill"),
            name: "rev-iso-skill",
            body: "Version 1",
            propagation: { mode: "trusted-all" },
          });
          yield* node.manager.setCliExport({
            skillId: seeded.definition.id,
            targetId: "cli-target",
            enabled: true,
          });
          // Mark the skill as local-modified so tryActivateLocalVersion enters the !shouldActivate branch.
          yield* fs.writeFileString(
            path.join(node.cliTargetDir, "rev-iso-skill", "SKILL.md"),
            "---\nname: rev-iso-skill\ndescription: Skill rev-iso-skill\n---\nLocal draft\n",
          );
          const modifiedState = yield* node.manager.listSyncedState;
          expect(
            modifiedState.installations.find((inst) => inst.skillId === seeded.definition.id)
              ?.status,
          ).toBe("local-modified");

          const observed = yield* Queue.unbounded<number>();
          const subFiber = yield* node.manager.syncedChanges.pipe(
            Stream.runForEach((state) =>
              Queue.offer(
                observed,
                state.installations.find((inst) => inst.skillId === seeded.definition.id)
                  ?.localVersions.length ?? 0,
              ).pipe(Effect.asVoid),
            ),
            Effect.forkChild,
          );
          // Initial snapshot emits once.
          expect(yield* Queue.take(observed)).toBe(1);

          // Unrelated catalog/job/discovery mutations must not trigger syncedChanges broadcasts.
          yield* node.manager.mutate({
            type: "source.save",
            source: {
              id: "community",
              label: "Git / HTTP Renamed",
              kind: "skills",
              enabled: true,
              executable: "",
              registry: "https://registry.npmjs.org",
            },
          });
          yield* node.manager.drain;
          yield* node.manager.tick;
          yield* Effect.yieldNow;
          expect(yield* Queue.size(observed)).toBe(0);

          // Stage v2 on disk under versions/ without adding it to installation.localVersions,
          // then call tryActivateLocalVersion -> enters !shouldActivate and must refresh syncedChanges.
          const v2Stage = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rev-iso-v2-" });
          yield* fs.writeFileString(
            path.join(v2Stage, "SKILL.md"),
            "---\nname: rev-iso-skill\ndescription: Skill rev-iso-skill\n---\nVersion 2\n",
          );
          const v2Inspected = yield* node.packages.inspect(v2Stage);
          const v2Dir = path.join(
            node.stateDir,
            "skills",
            "versions",
            seeded.definition.id,
            v2Inspected.digest,
          );
          yield* fs.makeDirectory(path.dirname(v2Dir), { recursive: true });
          yield* node.packages.inspect(v2Stage, v2Dir);

          expect(
            yield* node.manager.tryActivateLocalVersion({
              skillId: seeded.definition.id,
              digest: v2Inspected.digest,
            }),
          ).toBe(true);
          expect(yield* Queue.take(observed)).toBe(2);
          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );

  it.effect(
    "prevents unverified legacy tokens and spoofed peers from draining pendingRevocations and rejects unknown/deleted importVersionArchive without disk residue (B3 & M4)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const envA = EnvironmentId.make("env-pending-a");
          const envB = EnvironmentId.make("env-pending-b");
          const envC = EnvironmentId.make("env-pending-c");
          const nodeA = yield* makeSkillNode(envA);

          const revocable = yield* nodeA.seedSkill({
            skillId: SkillId.make("revocable-skill"),
            name: "revocable-skill",
            propagation: { mode: "trusted-all" },
          });

          // Fail outbound gossip to B so revocation stays queued in pendingRevocationsByPeer[envB].
          const peerLinksA = makePeerLinksStub([{ envId: envB, url: "https://env-b.offline" }], {
            resolveOverride: () =>
              Effect.fail(new PeerLinkError({ reason: "unreachable", message: "offline" })),
          });
          const syncA = yield* buildSkillSync(
            nodeA,
            peerLinksA,
            HttpClient.make(() => Effect.die("unexpected outbound HTTP")),
          );

          // Narrow propagation from trusted-all to local-only and enqueue gossip so B gets a pending revocation.
          const narrowed = yield* nodeA.manager.updateSkillPolicyOrScope({
            skillId: revocable.definition.id,
            propagation: { mode: "local-only", originEnvironmentId: envA },
          });
          yield* syncA.gossip(
            { definitions: [narrowed.definition] },
            {
              previousPropagations: new Map([[revocable.definition.id, { mode: "trusted-all" }]]),
            },
          );

          // Unverified legacy token claiming envB MUST NOT see or clear B's pendingRevocations.
          const legacyPull = yield* syncA.handlePeerSync({ definitions: [] }, envB, {
            sourceEnvironmentVerified: false,
          });
          expect(legacyPull.snapshot.revocations ?? []).toEqual([]);

          // Verified Peer C pulling gets no revocations for B.
          const peerCPull = yield* syncA.handlePeerSync({ definitions: [] }, envC, {
            sourceEnvironmentVerified: true,
          });
          expect(peerCPull.snapshot.revocations ?? []).toEqual([]);

          // Real verified Peer B pulling STILL receives its pending revocation intact.
          const peerBPull = yield* syncA.handlePeerSync({ definitions: [] }, envB, {
            sourceEnvironmentVerified: true,
          });
          expect(peerBPull.snapshot.revocations?.map((r) => r.skillId)).toEqual([
            revocable.definition.id,
          ]);

          // M4: importVersionArchive for unknown or deleted skillId fails cleanly with zero disk residue under versions/.
          const archive = yield* nodeA.manager.exportVersionArchive({
            skillId: revocable.definition.id,
            digest: revocable.digest,
          });
          const archiveFiles = archive.files.map((file) => ({
            path: file.path,
            contentsBase64: file.contentsBase64,
            mode: file.mode,
          }));
          const unknownSkillId = SkillId.make("unknown-archive-target");
          const unknownRes = yield* nodeA.manager
            .importVersionArchive({
              skillId: unknownSkillId,
              digest: revocable.digest,
              files: archiveFiles,
            })
            .pipe(Effect.result);
          expect(unknownRes._tag).toBe("Failure");
          expect(
            yield* fs.exists(path.join(nodeA.stateDir, "skills", "versions", unknownSkillId)),
          ).toBe(false);

          const deletedSkillId = SkillId.make("deleted-archive-target");
          const delClock = yield* nodeA.syncStore.advanceClock(envA);
          yield* nodeA.syncStore.upsertDefinitions([
            {
              ...revocable.definition,
              id: deletedSkillId,
              deleted: { value: IsoDateTime.make("2026-01-03T00:00:00.000Z"), clock: delClock },
            },
          ]);
          const deletedRes = yield* nodeA.manager
            .importVersionArchive({
              skillId: deletedSkillId,
              digest: revocable.digest,
              files: archiveFiles,
            })
            .pipe(Effect.result);
          expect(deletedRes._tag).toBe("Failure");
          expect(
            yield* fs.exists(path.join(nodeA.stateDir, "skills", "versions", deletedSkillId)),
          ).toBe(false);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
  );
});
