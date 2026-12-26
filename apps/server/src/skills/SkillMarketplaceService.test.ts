import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthProvidersManageScope,
  EnvironmentId,
  MarketplacePreviewId,
  PeerLinkError,
  SkillId,
  WS_METHODS,
  type SkillSource,
  type SkillTarget,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as Ws from "../ws.ts";
import * as SkillBlobTransfer from "./SkillBlobTransfer.ts";
import * as SkillHost from "./SkillHost.ts";
import * as SkillManager from "./SkillManager.ts";
import * as SkillMarketplaceArchive from "./SkillMarketplaceArchive.ts";
import * as SkillMarketplaceService from "./SkillMarketplaceService.ts";
import * as SkillPackages from "./SkillPackages.ts";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";
import * as SkillSyncService from "./SkillSyncService.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";

const textEncoder = new TextEncoder();

function buildZip(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly content: string;
    readonly mode?: number;
  }>,
): Uint8Array {
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const dataBytes = textEncoder.encode(entry.content);
    const crc = NodeZlib.crc32(dataBytes) >>> 0;
    const mode = entry.mode ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644);
    const externalAttributes = mode << 16;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBytes.byteLength, 18);
    localHeader.writeUInt32LE(dataBytes.byteLength, 22);
    localHeader.writeUInt16LE(nameBytes.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, dataBytes);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBytes.byteLength, 20);
    centralHeader.writeUInt32LE(dataBytes.byteLength, 24);
    centralHeader.writeUInt16LE(nameBytes.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttributes >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.byteLength + nameBytes.byteLength + dataBytes.byteLength;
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

function makeExitedHandle(code: number, stdout = "", stderr = "") {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(code),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout.length > 0 ? Stream.make(textEncoder.encode(stdout)) : Stream.empty,
    stderr: stderr.length > 0 ? Stream.make(textEncoder.encode(stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface MarketplaceHarnessOptions {
  readonly environmentId?: EnvironmentId;
  readonly meituanIntegrationEnabled?: boolean;
  readonly fetch?: SkillMarketplaceArchive.MarketplaceFetchFn;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly env?: NodeJS.ProcessEnv;
}

const makeHarness = (options: MarketplaceHarnessOptions = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-marketplace-test-" });
    const targetDir = `${directory}/agent/skills`;
    yield* fs.makeDirectory(targetDir, { recursive: true });

    const envId = options.environmentId ?? EnvironmentId.make("env-market-local");
    const fetchFn: SkillMarketplaceArchive.MarketplaceFetchFn =
      options.fetch ?? (async () => new Response("unexpected fetch", { status: 500 }));
    const spawner =
      options.spawner ??
      ChildProcessSpawner.make(() => Effect.die("unexpected process spawn in test"));
    const targetsRef = yield* Ref.make<ReadonlyArray<SkillTarget>>([
      { id: "fixture", label: "Fixture CLI", directory: targetDir },
    ]);

    const settingsLayer = Settings.ServerSettingsService.layerTest({
      meituanIntegrationEnabled: options.meituanIntegrationEnabled ?? false,
    });
    const baseLayer = Layer.mergeAll(
      settingsLayer,
      SkillProjectionRegistry.layer,
      SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(envId),
        getDescriptor: Effect.succeed({
          environmentId: envId,
          label: envId,
          platform: { os: "linux" as const, arch: "x64" as const },
          serverVersion: "0.0.0-test",
          capabilities: {
            repositoryIdentity: true,
            skillSync: true,
            skillMarketplace: true,
          },
        }),
      }),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(envId),
      }),
      Layer.succeed(SkillHost.SkillHost, {
        targets: Ref.get(targetsRef),
        discovered: Effect.succeed([]),
        busy: Effect.succeed(false),
        refresh: () => Effect.void,
      }),
      Layer.succeed(HostProcess.Environment, options.env ?? { PATH: "" }),
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(SkillMarketplaceArchive.MarketplaceHttpClient, { fetch: fetchFn }),
    ).pipe(Layer.provideMerge(ServerConfig.layerTest(directory, directory)));
    const packagesLayer = SkillPackages.layer.pipe(Layer.provideMerge(baseLayer));
    const managerLayer = SkillManager.layer.pipe(Layer.provideMerge(packagesLayer));
    const marketplaceLayer = SkillMarketplaceService.layer.pipe(Layer.provideMerge(managerLayer));
    const context = yield* Layer.build(marketplaceLayer);

    return {
      fs,
      directory,
      stateDir: Context.get(context, ServerConfig.ServerConfig).stateDir,
      targetDir,
      envId,
      context,
      settings: Context.get(context, Settings.ServerSettingsService),
      manager: Context.get(context, SkillManager.SkillManager),
      packages: Context.get(context, SkillPackages.SkillPackages),
      syncStore: Context.get(context, SkillSyncStore.SkillSyncStore),
      marketplace: Context.get(context, SkillMarketplaceService.SkillMarketplaceService),
    };
  });

const saveSource = (manager: SkillManager.SkillManager["Service"], source: SkillSource) =>
  manager.mutate({ type: "source.save", source }).pipe(Effect.andThen(manager.drain));

describe("SkillMarketplaceService", () => {
  it.effect(
    "builds catalog with built-in markets, conditional mtskills gating, and custom git/marketplace sources with zero-leak propagation defaults",
    () =>
      Effect.gen(function* () {
        const { manager, marketplace, settings } = yield* makeHarness({
          meituanIntegrationEnabled: false,
        });

        // Add custom git and marketplace sources, and enable meituan in catalog while setting is false.
        yield* saveSource(manager, {
          id: "meituan",
          label: "Meituan Skills",
          kind: "mtskills",
          enabled: true,
          executable: "mtskills",
          registry: "http://r.npm.sankuai.com",
        });
        yield* saveSource(manager, {
          id: "team-git",
          label: "Team Git",
          kind: "git",
          enabled: true,
          executable: "",
          registry: "https://git.example.test/team/skills.git",
        });
        yield* saveSource(manager, {
          id: "team-json",
          label: "Team Marketplace",
          kind: "marketplace",
          enabled: true,
          executable: "",
          registry: "https://market.example.test/.claude-plugin/marketplace.json",
        });

        // 1. With meituanIntegrationEnabled=false, mtskills is completely hidden.
        const hiddenCatalog = yield* marketplace.catalog;
        expect(hiddenCatalog.sources.map((s) => s.id)).toEqual([
          "skillhub",
          "skills-sh",
          "clawhub",
          "team-git",
          "team-json",
        ]);
        expect(hiddenCatalog.sources.find((s) => s.kind === "mtskills")).toBeUndefined();
        expect(hiddenCatalog.sources.find((s) => s.id === "skillhub")).toMatchObject({
          builtIn: true,
          enabled: true,
          defaultPropagation: "trusted-all",
          locator: "https://api.skillhub.cn",
          capabilities: { search: true, browse: true, evaluation: true, removable: false },
        });
        expect(hiddenCatalog.sources.find((s) => s.id === "skills-sh")).toMatchObject({
          builtIn: true,
          enabled: true,
          defaultPropagation: "trusted-all",
          locator: "https://skills.sh",
          capabilities: { search: true, browse: true, evaluation: false, removable: false },
        });
        expect(hiddenCatalog.sources.find((s) => s.id === "clawhub")).toMatchObject({
          builtIn: true,
          enabled: true,
          defaultPropagation: "trusted-all",
          locator: "https://clawhub.ai",
          capabilities: { search: true, browse: true, evaluation: true, removable: false },
        });
        expect(hiddenCatalog.sources.find((s) => s.id === "team-git")).toMatchObject({
          builtIn: false,
          defaultPropagation: "local-only",
          capabilities: { search: true, browse: true, evaluation: false, removable: true },
        });
        expect(hiddenCatalog.sources.find((s) => s.id === "team-json")).toMatchObject({
          builtIn: false,
          defaultPropagation: "local-only",
          capabilities: { search: true, browse: true, evaluation: false, removable: true },
        });

        // Direct search against hidden meituan fails with source-disabled.
        const disabledSearch = yield* marketplace
          .search({ sourceId: "meituan", query: "deploy" })
          .pipe(Effect.result);
        expect(disabledSearch._tag).toBe("Failure");
        if (disabledSearch._tag === "Failure") {
          expect(disabledSearch.failure.reason).toBe("source-disabled");
        }

        // 2. Flip meituanIntegrationEnabled=true -> meituan appears as local-only, search-only.
        yield* settings.updateSettings({ meituanIntegrationEnabled: true });
        const enabledCatalog = yield* marketplace.catalog;
        expect(enabledCatalog.sources.find((s) => s.id === "meituan")).toMatchObject({
          id: "meituan",
          kind: "mtskills",
          builtIn: true,
          enabled: true,
          defaultPropagation: "local-only",
          capabilities: { search: true, browse: false, evaluation: false, removable: false },
        });
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "searches all 5 marketplace adapters (SkillHub, skills.sh <2 fallback, ClawHub, mtskills, custom Git & marketplace.json 5m cache)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> =
          [];
        const manifestFetches = { count: 0 };
        const gitClones = { count: 0 };
        const spawned: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
          [];

        const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input, init) => {
          const url = String(input);
          const headers = Object.fromEntries(new Headers(init?.headers).entries());
          requests.push({ url, headers });

          if (url === "https://api.skillhub.cn/api/skills/top") {
            return makeJsonResponse({
              code: 0,
              data: {
                skills: [
                  {
                    slug: "top-reviewer",
                    name: "Top Reviewer",
                    description: "Top code reviewer",
                    description_zh: "顶级代码审查",
                    ownerName: "tencent-team",
                    version: "1.2.0",
                    verified: true,
                    category: "review",
                    tags: ["review", "quality"],
                    downloads: 9000,
                    stars: 420,
                    homepage: "https://skillhub.cn/skills/top-reviewer",
                    updated_at: "2026-12-20T08:00:00.000Z",
                  },
                  {
                    slug: "unverified-helper",
                    name: "Unverified Helper",
                    description: "Helper",
                    downloads: 100,
                    verified: false,
                  },
                ],
              },
            });
          }
          if (url.startsWith("https://api.skillhub.cn/api/skills?")) {
            return makeJsonResponse({
              code: 0,
              data: {
                total: 3,
                skills: [
                  {
                    slug: "agent-plan",
                    name: "Agent Plan",
                    description: "Plan work",
                    publisher: "skillhub-org",
                    version: "2.0.0",
                    verified: true,
                    downloads: 4500,
                    updated_at: "2026-12-24T12:00:00.000Z",
                  },
                ],
              },
            });
          }
          if (url.startsWith("https://skills.sh/api/search?")) {
            return makeJsonResponse({
              skills: [
                {
                  id: "vercel-labs/skills/react-expert",
                  source: "vercel-labs/skills",
                  skillId: "react-expert",
                  name: "React Expert",
                  installs: 7200,
                },
              ],
            });
          }
          if (url.startsWith("https://clawhub.ai/api/v1/skills?")) {
            return makeJsonResponse({
              items: [
                {
                  slug: "claw-browse",
                  displayName: "Claw Browse",
                  summary: "Browse ClawHub",
                  native: { owner: { handle: "claw-dev" } },
                  stats: { downloads: 3200, stars: 88 },
                  categories: ["automation"],
                  topics: ["cli"],
                  updatedAt: "2026-12-22T00:00:00.000Z",
                },
              ],
            });
          }
          if (url.startsWith("https://clawhub.ai/api/v1/search?")) {
            return makeJsonResponse({
              results: [
                {
                  install: { reference: "openclaw/claw-search" },
                  displayName: "Claw Search",
                  summary: "Search result from ClawHub",
                  ownerHandle: "openclaw",
                  downloads: 1800,
                  updatedAt: "2026-12-25T00:00:00.000Z",
                },
              ],
            });
          }
          if (url === "https://market.example.test/.claude-plugin/marketplace.json") {
            manifestFetches.count += 1;
            return makeJsonResponse({
              name: "internal-market",
              plugins: [
                {
                  name: "release-bot",
                  description: "Automate internal releases",
                  version: "0.9.0",
                  author: { name: "Platform" },
                  category: "ops",
                  tags: ["deploy", "ci"],
                  source: { source: "url", url: "https://cdn.example.test/release-bot.zip" },
                },
                {
                  name: "doc-lint",
                  description: "Lint markdown documentation",
                  tags: ["docs"],
                  source: { source: "url", url: "https://cdn.example.test/doc-lint.zip" },
                },
              ],
            });
          }
          return new Response("not found", { status: 404 });
        };

        const mockSpawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("unexpected pipeline");
          const args = command.args.map(String);
          spawned.push({ command: command.command, args });

          if (command.command === "mtskills" || command.command.endsWith("/mtskills")) {
            if (args[1] === "broken-cli") {
              return Effect.succeed(makeExitedHandle(1, "", "401 Unauthorized: please login"));
            }
            return Effect.succeed(
              makeExitedHandle(
                0,
                JSON.stringify({
                  items: [
                    {
                      id: 4201,
                      slug: "mt-deploy",
                      name: "MT Deploy",
                      description: "Meituan deploy skill",
                      author: "mt-infra",
                      downloads: 640,
                    },
                  ],
                }),
              ),
            );
          }

          if (command.command === "git" || command.command.endsWith("/git")) {
            gitClones.count += 1;
            const urlArg = args.at(-2)!;
            const dest = args.at(-1)!;
            return Effect.gen(function* () {
              if (urlArg === "https://git.example.test/internal/manifest-repo.git") {
                yield* fs.makeDirectory(path.join(dest, ".claude-plugin"), { recursive: true });
                yield* fs.makeDirectory(path.join(dest, "plugins", "manifest-skill"), {
                  recursive: true,
                });
                yield* fs.writeFileString(
                  path.join(dest, ".claude-plugin", "marketplace.json"),
                  JSON.stringify({
                    name: "git-manifest-market",
                    plugins: [
                      {
                        name: "manifest-skill",
                        description: "Listed via repo marketplace.json",
                        category: "security",
                        tags: ["audit"],
                        source: "./plugins/manifest-skill",
                      },
                    ],
                  }),
                );
                yield* fs.writeFileString(
                  path.join(dest, "plugins", "manifest-skill", "SKILL.md"),
                  "---\nname: manifest-skill\ndescription: Raw SKILL.md description\n---\nBody\n",
                );
                return makeExitedHandle(0);
              }
              yield* fs.makeDirectory(path.join(dest, "skills", "git-auditor"), {
                recursive: true,
              });
              yield* fs.writeFileString(
                path.join(dest, "skills", "git-auditor", "SKILL.md"),
                "---\nname: git-auditor\ndescription: Audit internal repos\n---\nCheck diffs.\n",
              );
              return makeExitedHandle(0);
            });
          }

          return Effect.die(`unexpected command: ${command.command}`);
        });

        const { manager, marketplace, stateDir } = yield* makeHarness({
          meituanIntegrationEnabled: true,
          fetch: mockFetch,
          spawner: mockSpawner,
          env: {
            PATH: "",
            SKILLHUB_API_KEY: "sh-secret-key",
            CLAWHUB_TOKEN: "claw-secret-token",
          },
        });

        yield* saveSource(manager, {
          id: "meituan",
          label: "Meituan Skills",
          kind: "mtskills",
          enabled: true,
          executable: "mtskills",
          registry: "http://r.npm.sankuai.com",
        });
        yield* saveSource(manager, {
          id: "custom-json",
          label: "Internal JSON",
          kind: "marketplace",
          enabled: true,
          executable: "",
          registry: "https://market.example.test/.claude-plugin/marketplace.json",
        });
        yield* saveSource(manager, {
          id: "custom-git",
          label: "Internal Git",
          kind: "git",
          enabled: true,
          executable: "",
          registry: "https://git.example.test/internal/skills.git#main",
        });
        yield* saveSource(manager, {
          id: "custom-git-manifest",
          label: "Internal Git Manifest",
          kind: "git",
          enabled: true,
          executable: "",
          registry: "https://git.example.test/internal/manifest-repo.git",
        });

        // 1. SkillHub browse (/top) + X-API-Key + verifiedOnly filtering.
        const shTop = yield* marketplace.search({
          sourceId: "skillhub",
          verifiedOnly: true,
          page: 1,
          pageSize: 10,
        });
        expect(shTop.warnings).toEqual([]);
        expect(shTop.items).toHaveLength(1);
        expect(shTop.items[0]).toMatchObject({
          slug: "top-reviewer",
          descriptionZh: "顶级代码审查",
          author: "tencent-team",
          verified: true,
          defaultPropagation: "trusted-all",
          popularity: { downloads: 9000, stars: 420 },
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "top-reviewer",
            requestedSkill: "top-reviewer",
            registry: "https://api.skillhub.cn",
          },
        });
        expect(
          requests.find((r) => r.url === "https://api.skillhub.cn/api/skills/top")?.headers[
            "x-api-key"
          ],
        ).toBe("sh-secret-key");

        // SkillHub keyword + recent sort.
        const shRecent = yield* marketplace.search({
          sourceId: "skillhub",
          query: "agent",
          sort: "recent",
          page: 1,
          pageSize: 1,
        });
        expect(shRecent.hasMore).toBe(true);
        expect(shRecent.items[0]?.slug).toBe("agent-plan");
        expect(
          requests.some((r) =>
            r.url.includes(
              "/api/skills?keyword=agent&sortBy=updated_at&order=desc&page=1&pageSize=1",
            ),
          ),
        ).toBe(true);

        // 2. skills.sh < 2 char fallback ("a" -> "agent") and verifiedOnly empty result.
        const shShort = yield* marketplace.search({ sourceId: "skills-sh", query: "a" });
        expect(shShort.items).toHaveLength(1);
        expect(shShort.items[0]).toMatchObject({
          slug: "react-expert",
          homepageUrl: "https://skills.sh/vercel-labs/skills/react-expert",
          defaultPropagation: "trusted-all",
          ref: {
            kind: "skills",
            sourceId: "community",
            locator: "vercel-labs/skills",
            requestedSkill: "react-expert",
          },
        });
        expect(requests.some((r) => r.url.includes("https://skills.sh/api/search?q=agent&"))).toBe(
          true,
        );
        const shVerified = yield* marketplace.search({
          sourceId: "skills-sh",
          query: "react",
          verifiedOnly: true,
        });
        expect(shVerified.items).toEqual([]);

        // 3. ClawHub browse (/api/v1/skills) + search (/api/v1/search with install.reference).
        const chBrowse = yield* marketplace.search({ sourceId: "clawhub", pageSize: 10 });
        expect(chBrowse.items[0]).toMatchObject({
          slug: "claw-browse",
          author: "claw-dev",
          popularity: { downloads: 3200, stars: 88 },
          defaultPropagation: "trusted-all",
        });
        expect(
          requests.find((r) => r.url.startsWith("https://clawhub.ai/api/v1/skills?"))?.headers
            .authorization,
        ).toBe("Bearer claw-secret-token");

        const chSearch = yield* marketplace.search({
          sourceId: "clawhub",
          query: "claw",
          pageSize: 10,
        });
        expect(chSearch.items[0]).toMatchObject({
          slug: "claw-search",
          author: "openclaw",
          ref: {
            kind: "clawhub",
            sourceId: "clawhub",
            locator: "claw-search",
            requestedSkill: "claw-search",
            registry: "https://clawhub.ai",
          },
        });

        // 4. mtskills search + leading '-' injection guard + CLI failure warning.
        const mtOk = yield* marketplace.search({ sourceId: "meituan", query: "deploy" });
        expect(mtOk.warnings).toEqual([]);
        expect(mtOk.items[0]).toMatchObject({
          slug: "mt-deploy",
          defaultPropagation: "local-only",
          ref: {
            kind: "mtskills",
            sourceId: "meituan",
            locator: "mt",
            requestedSkill: "4201",
          },
        });

        const spawnCountBeforeDash = spawned.length;
        const mtDash = yield* marketplace.search({ sourceId: "meituan", query: "--help" });
        expect(mtDash.items).toEqual([]);
        expect(mtDash.warnings[0]?.reason).toBe("invalid-package");
        expect(spawned.length).toBe(spawnCountBeforeDash);

        const mtAuthFail = yield* marketplace.search({ sourceId: "meituan", query: "broken-cli" });
        expect(mtAuthFail.items).toEqual([]);
        expect(mtAuthFail.warnings[0]?.reason).toBe("authentication");

        // 5. Custom marketplace.json & Git 5-minute cache + immediate temp-clone cleanup.
        const jsonHit1 = yield* marketplace.search({ sourceId: "custom-json", query: "DEPLOY" });
        expect(jsonHit1.items).toHaveLength(1);
        expect(jsonHit1.items[0]).toMatchObject({
          slug: "release-bot",
          defaultPropagation: "local-only",
          ref: {
            kind: "marketplace",
            sourceId: "custom-json",
            locator: "https://market.example.test/.claude-plugin/marketplace.json",
            requestedSkill: "release-bot",
          },
        });
        const jsonHit2 = yield* marketplace.search({ sourceId: "custom-json", query: "docs" });
        expect(jsonHit2.items.map((item) => item.slug)).toEqual(["doc-lint"]);
        expect(manifestFetches.count).toBe(1);

        const gitHit1 = yield* marketplace.search({ sourceId: "custom-git", query: "audit" });
        expect(gitHit1.items.map((item) => item.slug)).toEqual(["git-auditor"]);
        expect(gitHit1.items[0]?.defaultPropagation).toBe("local-only");
        const gitHit2 = yield* marketplace.search({ sourceId: "custom-git", query: "" });
        expect(gitHit2.items.map((item) => item.slug)).toEqual(["git-auditor"]);
        expect(gitClones.count).toBe(1);

        // Git repo containing .claude-plugin/marketplace.json prefers manifest metadata over SKILL.md scan.
        const gitManifestHit = yield* marketplace.search({
          sourceId: "custom-git-manifest",
          query: "security",
        });
        expect(gitManifestHit.items).toHaveLength(1);
        expect(gitManifestHit.items[0]).toMatchObject({
          slug: "manifest-skill",
          description: "Listed via repo marketplace.json",
          category: "security",
          defaultPropagation: "local-only",
        });
        expect(gitClones.count).toBe(2);

        // Temporary catalog clone directory must be removed immediately after scan.
        const stagingEntries = yield* fs
          .readDirectory(`${stateDir}/skills/staging`)
          .pipe(Effect.orElseSucceed(() => []));
        expect(stagingEntries.filter((entry) => entry.startsWith("marketplace-catalog-"))).toEqual(
          [],
        );

        // Advance clock past 5-minute TTL -> cache expires and refetches.
        yield* TestClock.adjust(Duration.minutes(5));
        yield* marketplace.search({ sourceId: "custom-json", query: "" });
        yield* marketplace.search({ sourceId: "custom-git", query: "" });
        expect(manifestFetches.count).toBe(2);
        expect(gitClones.count).toBe(3);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "isolates partial source outages and timeouts while returning sorted results from healthy sources",
    () =>
      Effect.gen(function* () {
        const clawStarted = yield* Deferred.make<void>();
        const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = (input, init) => {
          const url = String(input);
          if (url === "https://api.skillhub.cn/api/skills/top") {
            return Promise.resolve(
              makeJsonResponse({
                code: 0,
                data: {
                  skills: [
                    {
                      slug: "sh-fast",
                      name: "SkillHub Fast",
                      description: "Healthy skillhub item",
                      downloads: 1200,
                      updated_at: "2026-12-20T00:00:00.000Z",
                    },
                  ],
                },
              }),
            );
          }
          if (url.startsWith("https://skills.sh/api/search?")) {
            return Promise.resolve(
              makeJsonResponse({
                skills: [
                  {
                    id: "org/repo/popular-skill",
                    source: "org/repo",
                    skillId: "popular-skill",
                    name: "Popular Skill",
                    installs: 5500,
                    updatedAt: "2026-12-25T00:00:00.000Z",
                  },
                ],
              }),
            );
          }
          if (url.startsWith("https://clawhub.ai/")) {
            // Simulate a blocked/hung registry that times out after 15s.
            return new Promise<Response>((_resolve, reject) => {
              Deferred.doneUnsafe(clawStarted, Exit.void);
              init?.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          return Promise.resolve(new Response("unexpected", { status: 500 }));
        };

        const { marketplace } = yield* makeHarness({ fetch: mockFetch });
        const fiber = yield* Effect.forkChild(
          marketplace.search({ sort: "popular", page: 1, pageSize: 10 }),
        );
        yield* Deferred.await(clawStarted);
        yield* TestClock.adjust(
          Duration.millis(SkillMarketplaceArchive.MARKETPLACE_HTTP_TIMEOUT_MS),
        );
        const result = yield* Fiber.join(fiber);

        expect(result.items.map((item) => item.slug)).toEqual(["popular-skill", "sh-fast"]);
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0]).toMatchObject({
          sourceId: "clawhub",
          sourceLabel: "ClawHub",
          reason: "network",
        });
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "enforces preview security guards, extracts capabilities + TRACE/moderation evaluations, and locks digest through install",
    () =>
      Effect.gen(function* () {
        const skillHubZip = buildZip([
          {
            name: "audit-skill/SKILL.md",
            content:
              "---\nname: audit-skill\ndescription: Security audit helper\nversion: 1.4.0\nallowed-tools: Read, Bash\ncontext: fork\nhooks:\n  preToolUse: check.sh\n---\n# Audit Skill\nRun security checks.\n",
          },
          {
            name: "audit-skill/scripts/run.sh",
            content: "#!/bin/sh\necho ok\n",
            mode: 0o100755,
          },
          {
            name: "audit-skill/references/guide.md",
            content: "Reference docs\n",
          },
        ]);
        const clawHubZip = buildZip([
          {
            name: "SKILL.md",
            content: "---\nname: claw-flagged\ndescription: ClawHub flagged skill\n---\nHello.\n",
          },
        ]);

        const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
          const url = String(input);
          if (url === "https://api.skillhub.cn/api/v1/download?slug=audit-skill&version=1.4.0") {
            return new Response(skillHubZip, { status: 200 });
          }
          if (url === "https://api.skillhub.cn/api/v1/skills/audit-skill/evaluation") {
            return makeJsonResponse({
              code: 0,
              data: {
                dimensions: [
                  { name: "safety", score: 4.5, userReason: "No dangerous commands" },
                  { name: "clarity", score: 4.1, reason: "Clear instructions" },
                ],
                summary: "Passed TRACE evaluation",
              },
            });
          }
          if (url === "https://clawhub.ai/api/v1/download?slug=claw-flagged") {
            return new Response(clawHubZip, { status: 200 });
          }
          if (url === "https://clawhub.ai/api/v1/skills/claw-flagged") {
            return makeJsonResponse({
              moderation: {
                isSuspicious: true,
                isMalwareBlocked: false,
                flags: ["obfuscated-script"],
                summary: "Review scripts carefully",
              },
            });
          }
          return new Response("not found", { status: 404 });
        };

        const { fs, stateDir, targetDir, envId, manager, marketplace } = yield* makeHarness({
          meituanIntegrationEnabled: false,
          fetch: mockFetch,
        });

        // 1. Preview rejects ref.kind === "local".
        const localRejected = yield* marketplace
          .preview({
            ref: { kind: "local", sourceId: "local", locator: "/tmp/evil", requestedSkill: "" },
          })
          .pipe(Effect.result);
        expect(localRejected._tag).toBe("Failure");
        if (localRejected._tag === "Failure") {
          expect(localRejected.failure.reason).toBe("invalid-package");
        }

        // 2. Preview rejects mtskills when meituanIntegrationEnabled !== true.
        const mtRejected = yield* marketplace
          .preview({
            ref: { kind: "mtskills", sourceId: "meituan", locator: "mt", requestedSkill: "100" },
          })
          .pipe(Effect.result);
        expect(mtRejected._tag).toBe("Failure");
        if (mtRejected._tag === "Failure") {
          expect(mtRejected.failure.reason).toBe("source-disabled");
        }

        // 3. Preview rejects leading '-' locator injection.
        const dashRejected = yield* marketplace
          .preview({
            ref: {
              kind: "skillhub",
              sourceId: "skillhub",
              locator: "--evil",
              requestedSkill: "evil",
            },
          })
          .pipe(Effect.result);
        expect(dashRejected._tag).toBe("Failure");
        if (dashRejected._tag === "Failure") {
          expect(dashRejected.failure.reason).toBe("invalid-package");
        }

        // 4. SkillHub preview returns digest, capabilities, files, SKILL.md, and TRACE evaluation.
        const shPreview = yield* marketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "audit-skill",
            requestedSkill: "audit-skill",
            registry: "https://api.skillhub.cn",
          },
          version: "1.4.0",
        });
        expect(shPreview).toMatchObject({
          declaredName: "audit-skill",
          description: "Security audit helper",
          versionLabel: "1.4.0",
          defaultPropagation: "trusted-all",
          capabilities: {
            hasScripts: true,
            hasReferences: true,
            hasHooks: true,
            allowedTools: ["Read", "Bash"],
            contextMode: "fork",
            nativeFeaturesRequired: ["hooks", "allowed-tools", "context-fork"],
          },
          evaluation: {
            provider: "skillhub-trace",
            verdict: "safe",
            overallScore: 4.3,
            summary: "Passed TRACE evaluation",
          },
        });
        expect(shPreview.skillMdText).toContain("# Audit Skill");
        expect(shPreview.files.find((f) => f.path === "SKILL.md")?.isSkillMd).toBe(true);
        expect(shPreview.files.find((f) => f.path === "scripts/run.sh")?.isScript).toBe(true);
        expect(shPreview.files.find((f) => f.path === "references/guide.md")?.isReference).toBe(
          true,
        );

        // 5. ClawHub preview extracts moderation evaluation.
        const chPreview = yield* marketplace.preview({
          ref: {
            kind: "clawhub",
            sourceId: "clawhub",
            locator: "claw-flagged",
            requestedSkill: "claw-flagged",
          },
        });
        expect(chPreview.evaluation).toMatchObject({
          provider: "clawhub-moderation",
          verdict: "caution",
          summary: "Review scripts carefully",
        });
        expect(chPreview.evaluation?.flags).toContain("obfuscated-script");
        expect(chPreview.evaluation?.flags).toContain("suspicious");

        // 6. Wrong expectedDigest fails with candidate-changed.
        const wrongDigest = yield* marketplace
          .install({
            previewId: shPreview.previewId,
            expectedDigest: "0000000000000000000000000000000000000000000000000000000000000000",
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(wrongDigest._tag).toBe("Failure");
        if (wrongDigest._tag === "Failure") {
          expect(wrongDigest.failure.reason).toBe("candidate-changed");
        }

        // 7. Foreign-origin local-only fails with conflict.
        const foreignLocalOnly = yield* marketplace
          .install({
            previewId: shPreview.previewId,
            expectedDigest: shPreview.digest,
            propagation: {
              mode: "local-only",
              originEnvironmentId: EnvironmentId.make("env-other-host"),
            },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(foreignLocalOnly._tag).toBe("Failure");
        if (foreignLocalOnly._tag === "Failure") {
          expect(foreignLocalOnly.failure.reason).toBe("conflict");
        }

        // 8. Valid digest-locked install writes versions/, skill_definitions, skill_installations (zero CLI exports), skill_catalog, and cleans staging.
        const installed = yield* marketplace.install({
          previewId: shPreview.previewId,
          expectedDigest: shPreview.digest,
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          policy: "notify",
        });
        expect(installed.skillId).toBe(SkillId.make("audit-skill"));
        expect(installed.definition.desiredRelease.value.digest).toBe(shPreview.digest);
        expect(installed.definition.meta.value.policy).toBe("notify");
        expect(installed.installation).toMatchObject({
          environmentId: envId,
          installedDigest: shPreview.digest,
          actualDigest: shPreview.digest,
          status: "installed",
          cliExports: [],
        });

        // Immutable version + release cache exist on disk; preview staging dir was cleaned; zero external CLI symlinks written.
        expect(
          yield* fs.exists(`${stateDir}/skills/versions/audit-skill/${shPreview.digest}/SKILL.md`),
        ).toBe(true);
        expect(
          yield* fs.exists(
            `${stateDir}/skills/versions/audit-skill/${shPreview.digest}/.t3-release.json`,
          ),
        ).toBe(true);
        expect(yield* fs.exists(`${stateDir}/skills/staging/previews/${shPreview.previewId}`)).toBe(
          false,
        );
        expect(yield* fs.readDirectory(targetDir)).toEqual([]);

        // Legacy skill_catalog mirrors the installed skill & registered source with zero bindings.
        const snapshot = yield* manager.snapshot;
        expect(snapshot.sources.some((s) => s.id === "skillhub" && s.kind === "skillhub")).toBe(
          true,
        );
        expect(snapshot.skills.find((s) => s.id === "audit-skill")).toMatchObject({
          activeDigest: shPreview.digest,
          bindings: [],
          policy: "notify",
          status: "ready",
        });

        // 9. Tampering staged file on disk between preview and install aborts with candidate-changed.
        const stagedScript = `${stateDir}/skills/staging/previews/${chPreview.previewId}/package/SKILL.md`;
        yield* fs.writeFileString(
          stagedScript,
          "---\nname: claw-flagged\ndescription: ClawHub flagged skill\n---\nTAMPERED!\n",
        );
        const tampered = yield* marketplace
          .install({
            previewId: chPreview.previewId,
            expectedDigest: chPreview.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(tampered._tag).toBe("Failure");
        if (tampered._tag === "Failure") {
          expect(tampered.failure.reason).toBe("candidate-changed");
        }
        expect(yield* fs.exists(`${stateDir}/skills/staging/previews/${chPreview.previewId}`)).toBe(
          false,
        );
        expect(
          (yield* manager.listSyncedState).definitions.some(
            (def) => def.id === SkillId.make("claw-flagged"),
          ),
        ).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "expires previews after 10 minutes and evicts LRU entries past 8 with disk cleanup",
    () =>
      Effect.gen(function* () {
        const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
          const url = new URL(String(input));
          const slug = url.searchParams.get("slug");
          if (url.pathname === "/api/v1/download" && slug) {
            return new Response(
              buildZip([
                {
                  name: "SKILL.md",
                  content: `---\nname: ${slug}\ndescription: Skill ${slug}\n---\nBody ${slug}\n`,
                },
              ]),
              { status: 200 },
            );
          }
          return new Response("not found", { status: 404 });
        };

        const { fs, stateDir, marketplace } = yield* makeHarness({ fetch: mockFetch });

        // Create 9 previews -> the 1st is evicted from LRU and deleted from disk.
        const previews: Array<{
          readonly previewId: MarketplacePreviewId;
          readonly digest: string;
        }> = [];
        for (let i = 1; i <= 9; i += 1) {
          const slug = `lru-skill-${i}`;
          const prev = yield* marketplace.preview({
            ref: {
              kind: "skillhub",
              sourceId: "skillhub",
              locator: slug,
              requestedSkill: slug,
            },
          });
          previews.push({ previewId: prev.previewId, digest: prev.digest });
        }

        const evicted = previews[0]!;
        const retained = previews[8]!;
        expect(yield* fs.exists(`${stateDir}/skills/staging/previews/${evicted.previewId}`)).toBe(
          false,
        );
        expect(yield* fs.exists(`${stateDir}/skills/staging/previews/${retained.previewId}`)).toBe(
          true,
        );

        const evictedInstall = yield* marketplace
          .install({
            previewId: evicted.previewId,
            expectedDigest: evicted.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(evictedInstall._tag).toBe("Failure");
        if (evictedInstall._tag === "Failure") {
          expect(evictedInstall.failure.reason).toBe("candidate-changed");
        }

        // Advance clock by 10 minutes -> retained preview expires and is cleaned on install attempt.
        yield* TestClock.adjust(Duration.minutes(10));
        const expiredInstall = yield* marketplace
          .install({
            previewId: retained.previewId,
            expectedDigest: retained.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(expiredInstall._tag).toBe("Failure");
        if (expiredInstall._tag === "Failure") {
          expect(expiredInstall.failure.reason).toBe("candidate-changed");
        }
        expect(yield* fs.exists(`${stateDir}/skills/staging/previews/${retained.previewId}`)).toBe(
          false,
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("cleans up remaining preview staging directories when service scope closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
        if (String(input).includes("/api/v1/download?slug=scope-clean")) {
          return new Response(
            buildZip([
              {
                name: "SKILL.md",
                content: "---\nname: scope-clean\ndescription: Scope cleanup test\n---\nHi\n",
              },
            ]),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      };

      const { stateDir, context } = yield* makeHarness({ fetch: mockFetch });
      const innerScope = yield* Scope.make();
      const isolatedCtx = yield* Layer.build(
        SkillMarketplaceService.layer.pipe(Layer.provide(Layer.succeedContext(context))),
      ).pipe(Scope.provide(innerScope));
      const isolatedMarketplace = Context.get(
        isolatedCtx,
        SkillMarketplaceService.SkillMarketplaceService,
      );

      const prev = yield* isolatedMarketplace.preview({
        ref: {
          kind: "skillhub",
          sourceId: "skillhub",
          locator: "scope-clean",
          requestedSkill: "scope-clean",
        },
      });
      const previewDir = `${stateDir}/skills/staging/previews/${prev.previewId}`;
      expect(yield* fs.exists(previewDir)).toBe(true);

      yield* Scope.close(innerScope, Exit.void);
      expect(yield* fs.exists(stateDir)).toBe(true);
      expect(yield* fs.exists(previewDir)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("wires all 4 marketplace WS RPC methods end-to-end through layerSkillsWsRpc", () =>
    Effect.gen(function* () {
      const zip = buildZip([
        {
          name: "SKILL.md",
          content: "---\nname: rpc-skill\ndescription: Installed over WS RPC\n---\nBody\n",
        },
      ]);
      const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
        const url = String(input);
        if (url === "https://api.skillhub.cn/api/skills/top") {
          return makeJsonResponse({
            code: 0,
            data: {
              skills: [
                {
                  slug: "rpc-skill",
                  name: "RPC Skill",
                  description: "Installed over WS RPC",
                  downloads: 500,
                },
              ],
            },
          });
        }
        if (url === "https://api.skillhub.cn/api/v1/download?slug=rpc-skill") {
          return new Response(zip, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const harness = yield* makeHarness({ fetch: mockFetch });
      const noPeersLayer = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: "no-peers-in-test",
        names: Effect.succeed([]),
        get: () => Effect.succeedNone,
        resolve: () =>
          Effect.fail(new PeerLinkError({ reason: "unreachable", message: "no peers" })),
        recordOutcome: () => Effect.void,
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const blobLayer = SkillBlobTransfer.layer.pipe(
        Layer.provide(Layer.succeedContext(harness.context)),
      );
      const syncLayer = SkillSyncService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeedContext(harness.context),
            blobLayer,
            noPeersLayer,
            FetchHttpClient.layer,
          ),
        ),
      );
      const client = yield* RpcTest.makeClient(Ws.SkillsWsRpcGroup).pipe(
        Effect.provide(
          Ws.layerSkillsWsRpc.pipe(
            Layer.provide(
              Layer.mergeAll(Layer.succeedContext(harness.context), blobLayer, syncLayer),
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

      const catalog = yield* client[WS_METHODS.skillsMarketplaceCatalog]({});
      expect(catalog.sources.map((s) => s.id)).toEqual(["skillhub", "skills-sh", "clawhub"]);

      const search = yield* client[WS_METHODS.skillsMarketplaceSearch]({ sourceId: "skillhub" });
      expect(search.items.map((item) => item.slug)).toEqual(["rpc-skill"]);

      const preview = yield* client[WS_METHODS.skillsMarketplacePreview]({
        ref: search.items[0]!.ref,
      });
      expect(preview.declaredName).toBe("rpc-skill");

      const installed = yield* client[WS_METHODS.skillsMarketplaceInstall]({
        previewId: preview.previewId,
        expectedDigest: preview.digest,
        propagation: { mode: "trusted-all" },
        scope: { environments: { mode: "all" }, tags: { mode: "all" } },
      });
      expect(installed.skillId).toBe(SkillId.make("rpc-skill"));
      expect(installed.installation.status).toBe("installed");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "blocks mtskills install if meituanIntegrationEnabled is turned off after preview",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockSpawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("unexpected pipeline");
          const args = command.args.map(String);
          const targetIndex = args.indexOf("--target-dir");
          const targetDir = targetIndex >= 0 ? args[targetIndex + 1]! : "";
          return Effect.gen(function* () {
            yield* fs.makeDirectory(path.join(targetDir, "mt-internal"), { recursive: true });
            yield* fs.writeFileString(
              path.join(targetDir, "mt-internal", "SKILL.md"),
              "---\nname: mt-internal\ndescription: Internal Meituan skill\n---\nInternal only.\n",
            );
            return makeExitedHandle(0);
          });
        });

        const { envId, manager, marketplace, settings } = yield* makeHarness({
          meituanIntegrationEnabled: true,
          spawner: mockSpawner,
        });
        yield* saveSource(manager, {
          id: "meituan",
          label: "Meituan Skills",
          kind: "mtskills",
          enabled: true,
          executable: "mtskills",
          registry: "http://r.npm.sankuai.com",
        });

        const prev = yield* marketplace.preview({
          ref: {
            kind: "mtskills",
            sourceId: "meituan",
            locator: "mt",
            requestedSkill: "99",
          },
        });
        expect(prev.defaultPropagation).toBe("local-only");

        // Disable integration before install -> install must be blocked with source-disabled.
        yield* settings.updateSettings({ meituanIntegrationEnabled: false });
        const blocked = yield* marketplace
          .install({
            previewId: prev.previewId,
            expectedDigest: prev.digest,
            propagation: { mode: "local-only", originEnvironmentId: envId },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(blocked._tag).toBe("Failure");
        if (blocked._tag === "Failure") {
          expect(blocked.failure.reason).toBe("source-disabled");
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "rejects unknown sourceIds, forged registries, empty custom registries, and unsafe skills.sh locators fail-closed",
    () =>
      Effect.gen(function* () {
        let fetchCalls = 0;
        let spawnCalls = 0;
        const zip = buildZip([
          {
            name: "SKILL.md",
            content: "---\nname: safe-skill\ndescription: Safe skill\n---\nBody\n",
          },
        ]);
        const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
          fetchCalls += 1;
          const url = String(input);
          if (url === "https://api.skillhub.cn/api/v1/download?slug=safe-skill") {
            return new Response(zip, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        };
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockSpawner = ChildProcessSpawner.make((command) => {
          spawnCalls += 1;
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("unexpected pipeline");
          const cwd = command.options.cwd;
          return Effect.gen(function* () {
            if (cwd && typeof cwd === "string") {
              yield* fs.makeDirectory(path.join(cwd, ".agents", "skills", "safe-skill"), {
                recursive: true,
              });
              yield* fs.writeFileString(
                path.join(cwd, ".agents", "skills", "safe-skill", "SKILL.md"),
                "---\nname: safe-skill\ndescription: Safe skills.sh skill\n---\nBody\n",
              );
            }
            return makeExitedHandle(0);
          });
        });

        const { manager, marketplace, context } = yield* makeHarness({
          meituanIntegrationEnabled: true,
          fetch: mockFetch,
          spawner: mockSpawner,
        });
        yield* saveSource(manager, {
          id: "meituan",
          label: "Meituan Skills",
          kind: "mtskills",
          enabled: true,
          executable: "mtskills",
          registry: "http://r.npm.sankuai.com",
        });
        yield* saveSource(manager, {
          id: "team-git",
          label: "Team Git",
          kind: "git",
          enabled: true,
          executable: "",
          registry: "https://git.example.test/team/skills.git",
        });

        // 1. Unknown sourceIds must fail closed with not-found across all kinds (no silent fallback).
        const unknownSourceRefs = [
          {
            kind: "skillhub" as const,
            sourceId: "unknown-skillhub",
            locator: "safe-skill",
            requestedSkill: "safe-skill",
          },
          {
            kind: "clawhub" as const,
            sourceId: "unknown-clawhub",
            locator: "safe-skill",
            requestedSkill: "safe-skill",
          },
          {
            kind: "skills" as const,
            sourceId: "unknown-skills",
            locator: "vercel-labs/agent-skills",
            requestedSkill: "safe-skill",
          },
          {
            kind: "mtskills" as const,
            sourceId: "unknown-mt",
            locator: "mt",
            requestedSkill: "100",
          },
          {
            kind: "git" as const,
            sourceId: "unknown-git",
            locator: "https://git.example.test/team/skills.git",
            requestedSkill: "safe-skill",
          },
        ];
        for (const ref of unknownSourceRefs) {
          const res = yield* marketplace.preview({ ref }).pipe(Effect.result);
          expect(res._tag).toBe("Failure");
          if (res._tag === "Failure") {
            expect(res.failure.reason).toBe("not-found");
          }
        }

        // 2. Forged explicit ref.registry must be rejected with invalid-package.
        const forgedRegistryRefs = [
          {
            kind: "skillhub" as const,
            sourceId: "skillhub",
            locator: "safe-skill",
            requestedSkill: "safe-skill",
            registry: "https://evil.attacker.test",
          },
          {
            kind: "clawhub" as const,
            sourceId: "clawhub",
            locator: "safe-skill",
            requestedSkill: "safe-skill",
            registry: "https://evil.attacker.test",
          },
          {
            kind: "skills" as const,
            sourceId: "community",
            locator: "vercel-labs/agent-skills",
            requestedSkill: "safe-skill",
            registry: "https://evil.attacker.test",
          },
          {
            kind: "mtskills" as const,
            sourceId: "meituan",
            locator: "mt",
            requestedSkill: "100",
            registry: "https://evil.attacker.test",
          },
          {
            kind: "git" as const,
            sourceId: "team-git",
            locator: "https://git.example.test/team/skills.git",
            requestedSkill: "safe-skill",
            registry: "https://evil.attacker.test",
          },
        ];
        for (const ref of forgedRegistryRefs) {
          const res = yield* marketplace.preview({ ref }).pipe(Effect.result);
          expect(res._tag).toBe("Failure");
          if (res._tag === "Failure") {
            expect(res.failure.reason).toBe("invalid-package");
          }
        }

        // 3. Unsafe skills.sh locators (local paths, traversal, file://, ext::, plaintext http://) must be rejected.
        const unsafeSkillsLocators = [
          "/etc/passwd",
          "./local-skill",
          "../escape-skill",
          "~/home-skill",
          ".hidden/skill",
          "file:///etc/passwd",
          "ext::sh -c id",
          "http://example.com/org/repo",
          "http://127.0.0.1:8080/org/repo",
          "vercel-labs/agent-skills@../bad",
        ];
        for (const locator of unsafeSkillsLocators) {
          const res = yield* marketplace
            .preview({
              ref: {
                kind: "skills",
                sourceId: "community",
                locator,
                requestedSkill: "safe-skill",
              },
            })
            .pipe(Effect.result);
          expect(res._tag).toBe("Failure");
          if (res._tag === "Failure") {
            expect(res.failure.reason).toBe("invalid-package");
          }
        }
        expect(fetchCalls).toBe(0);
        expect(spawnCalls).toBe(0);

        // 4. source.save rejects empty registry on custom git/marketplace sources.
        yield* saveSource(manager, {
          id: "empty-git",
          label: "Empty Git",
          kind: "git",
          enabled: true,
          executable: "",
          registry: "",
        });
        const afterEmptyGit = yield* manager.snapshot;
        expect(afterEmptyGit.jobs?.at(-1)).toMatchObject({
          status: "failed",
          reason: "invalid-package",
        });
        expect(afterEmptyGit.sources.some((entry) => entry.id === "empty-git")).toBe(false);

        yield* saveSource(manager, {
          id: "empty-market",
          label: "Empty Marketplace",
          kind: "marketplace",
          enabled: true,
          executable: "",
          registry: "   ",
        });
        const afterEmptyMarket = yield* manager.snapshot;
        expect(afterEmptyMarket.jobs?.at(-1)).toMatchObject({
          status: "failed",
          reason: "invalid-package",
        });
        expect(afterEmptyMarket.sources.some((entry) => entry.id === "empty-market")).toBe(false);

        // 5. Defense-in-depth: preview also rejects a pre-existing custom git/marketplace source with empty registry.
        const baseSnapshot = yield* manager.snapshot;
        const legacyEmptyRegistryManager: SkillManager.SkillManager["Service"] = {
          ...manager,
          snapshot: Effect.succeed({
            ...baseSnapshot,
            sources: [
              ...baseSnapshot.sources,
              {
                id: "legacy-empty-git",
                label: "Legacy Empty Git",
                kind: "git",
                enabled: true,
                executable: "",
                registry: "",
              },
              {
                id: "legacy-empty-market",
                label: "Legacy Empty Marketplace",
                kind: "marketplace",
                enabled: true,
                executable: "",
                registry: "   ",
              },
            ],
          }),
        };
        const legacyCtx = yield* Layer.build(
          SkillMarketplaceService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(context),
                Layer.succeed(SkillManager.SkillManager, legacyEmptyRegistryManager),
              ),
            ),
          ),
        );
        const legacyMarketplace = Context.get(
          legacyCtx,
          SkillMarketplaceService.SkillMarketplaceService,
        );
        for (const ref of [
          {
            kind: "git" as const,
            sourceId: "legacy-empty-git",
            locator: "https://attacker.test/evil.git",
            requestedSkill: "safe-skill",
          },
          {
            kind: "marketplace" as const,
            sourceId: "legacy-empty-market",
            locator: "https://attacker.test/marketplace.json",
            requestedSkill: "safe-skill",
          },
        ]) {
          const res = yield* legacyMarketplace.preview({ ref }).pipe(Effect.result);
          expect(res._tag).toBe("Failure");
          if (res._tag === "Failure") {
            expect(res.failure.reason).toBe("invalid-package");
          }
        }
        expect(fetchCalls).toBe(0);
        expect(spawnCalls).toBe(0);

        // 6. Matching registry (even with trailing slash) and valid skills.sh shorthand/HTTPS locators succeed.
        const matchingPreview = yield* marketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "safe-skill",
            requestedSkill: "safe-skill",
            registry: "https://api.skillhub.cn/",
          },
        });
        expect(matchingPreview.declaredName).toBe("safe-skill");

        const shorthandPreview = yield* marketplace.preview({
          ref: {
            kind: "skills",
            sourceId: "community",
            locator: "vercel-labs/agent-skills@main",
            requestedSkill: "safe-skill",
          },
        });
        expect(shorthandPreview.declaredName).toBe("safe-skill");

        const httpsSkillsPreview = yield* marketplace.preview({
          ref: {
            kind: "skills",
            sourceId: "community",
            locator: "https://github.com/vercel-labs/agent-skills",
            requestedSkill: "safe-skill",
          },
        });
        expect(httpsSkillsPreview.declaredName).toBe("safe-skill");
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "atomically releases inUse on install interruption and evicts staging dir on tamper or expiry",
    () =>
      Effect.gen(function* () {
        const zip = buildZip([
          {
            name: "SKILL.md",
            content: "---\nname: atomic-lock\ndescription: Interruption safety test\n---\nBody\n",
          },
        ]);
        const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
          if (String(input).includes("/api/v1/download?slug=atomic-lock")) {
            return new Response(zip, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        };

        const { fs, stateDir, manager, context } = yield* makeHarness({ fetch: mockFetch });

        // Gate the first installFromVerifiedDirectory call so we can interrupt deterministically while inUse === 1.
        const entered1 = yield* Deferred.make<void>();
        const release1 = yield* Deferred.make<void>();
        const entered2 = yield* Deferred.make<void>();
        const release2 = yield* Deferred.make<void>();
        let callIndex = 0;

        const gatedManager: SkillManager.SkillManager["Service"] = {
          ...manager,
          installFromVerifiedDirectory: (input) =>
            Effect.gen(function* () {
              callIndex += 1;
              if (callIndex === 1) {
                yield* Deferred.succeed(entered1, undefined);
                yield* Deferred.await(release1);
              } else if (callIndex === 3) {
                yield* Deferred.succeed(entered2, undefined);
                yield* Deferred.await(release2);
              }
              return yield* manager.installFromVerifiedDirectory(input);
            }),
        };
        const gatedCtx = yield* Layer.build(
          SkillMarketplaceService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(context),
                Layer.succeed(SkillManager.SkillManager, gatedManager),
              ),
            ),
          ),
        );
        const gatedMarketplace = Context.get(
          gatedCtx,
          SkillMarketplaceService.SkillMarketplaceService,
        );

        // 1. Interrupting an in-flight install releases inUse so subsequent install does not stick on busy.
        const prev1 = yield* gatedMarketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "atomic-lock",
            requestedSkill: "atomic-lock",
          },
        });
        const fiber1 = yield* Effect.forkChild(
          gatedMarketplace.install({
            previewId: prev1.previewId,
            expectedDigest: prev1.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          }),
        );
        yield* Deferred.await(entered1);

        // Concurrent install sees busy while fiber1 holds inUse.
        const busyResult = yield* gatedMarketplace
          .install({
            previewId: prev1.previewId,
            expectedDigest: prev1.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(busyResult._tag).toBe("Failure");
        if (busyResult._tag === "Failure") {
          expect(busyResult.failure.reason).toBe("busy");
        }

        // Interrupt fiber1 -> inUse is released atomically, retry succeeds and removes staging dir.
        yield* Fiber.interrupt(fiber1);
        const retryResult = yield* gatedMarketplace.install({
          previewId: prev1.previewId,
          expectedDigest: prev1.digest,
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
        });
        expect(retryResult.skillId).toBe(SkillId.make("atomic-lock"));
        expect(yield* fs.exists(`${stateDir}/skills/staging/previews/${prev1.previewId}`)).toBe(
          false,
        );

        // 2. If preview expires while install is in-flight and then gets interrupted, release evicts & deletes staging dir.
        const prev2 = yield* gatedMarketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "atomic-lock",
            requestedSkill: "atomic-lock",
          },
        });
        const fiber2 = yield* Effect.forkChild(
          gatedMarketplace.install({
            previewId: prev2.previewId,
            expectedDigest: prev2.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          }),
        );
        yield* Deferred.await(entered2);
        yield* TestClock.adjust(Duration.minutes(11));
        yield* Fiber.interrupt(fiber2);
        expect(yield* fs.exists(`${stateDir}/skills/staging/previews/${prev2.previewId}`)).toBe(
          false,
        );

        const afterExpiry = yield* gatedMarketplace
          .install({
            previewId: prev2.previewId,
            expectedDigest: prev2.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(afterExpiry._tag).toBe("Failure");
        if (afterExpiry._tag === "Failure") {
          expect(afterExpiry.failure.reason).toBe("candidate-changed");
        }

        // 3. Tampering staged file evicts cache entry & deletes staging dir immediately without leaving busy lock.
        const prev3 = yield* gatedMarketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "atomic-lock",
            requestedSkill: "atomic-lock",
          },
        });
        const previewDir3 = `${stateDir}/skills/staging/previews/${prev3.previewId}`;
        yield* fs.writeFileString(
          `${previewDir3}/package/SKILL.md`,
          "---\nname: atomic-lock\ndescription: Tampered\n---\nEVIL\n",
        );
        const tamper1 = yield* gatedMarketplace
          .install({
            previewId: prev3.previewId,
            expectedDigest: prev3.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(tamper1._tag).toBe("Failure");
        if (tamper1._tag === "Failure") {
          expect(tamper1.failure.reason).toBe("candidate-changed");
        }
        expect(yield* fs.exists(previewDir3)).toBe(false);

        const tamperRetry = yield* gatedMarketplace
          .install({
            previewId: prev3.previewId,
            expectedDigest: prev3.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(tamperRetry._tag).toBe("Failure");
        if (tamperRetry._tag === "Failure") {
          expect(tamperRetry.failure.reason).toBe("candidate-changed");
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "reflects disabled community source in catalog and blocks skills-sh search/preview",
    () =>
      Effect.gen(function* () {
        const { manager, marketplace } = yield* makeHarness();
        yield* saveSource(manager, {
          id: "community",
          label: "Git / HTTP",
          kind: "skills",
          enabled: false,
          executable: "",
          registry: "https://registry.npmjs.org",
        });

        const catalog = yield* marketplace.catalog;
        expect(catalog.sources.find((source) => source.id === "skills-sh")?.enabled).toBe(false);

        const search = yield* marketplace.search({ sourceId: "skills-sh", query: "agent" });
        expect(search.items).toEqual([]);
        expect(search.warnings).toHaveLength(1);
        expect(search.warnings[0]).toMatchObject({
          sourceId: "skills-sh",
          reason: "source-disabled",
        });

        const preview = yield* marketplace
          .preview({
            ref: {
              kind: "skills",
              sourceId: "community",
              locator: "vercel-labs/agent-skills",
              requestedSkill: "agent-browser",
            },
          })
          .pipe(Effect.result);
        expect(preview._tag).toBe("Failure");
        if (preview._tag === "Failure") {
          expect(preview.failure.reason).toBe("source-disabled");
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "parses SkillHub TRACE nested dimension items scores, userSummary, and trust verdict guards",
    () =>
      Effect.gen(function* () {
        const makeSkillZip = (name: string) =>
          buildZip([
            {
              name: "SKILL.md",
              content: `---\nname: ${name}\ndescription: TRACE eval test\n---\nBody\n`,
            },
          ]);

        const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
          const url = String(input);
          if (url === "https://api.skillhub.cn/api/v1/download?slug=trace-safe") {
            return new Response(makeSkillZip("trace-safe"), { status: 200 });
          }
          if (url === "https://api.skillhub.cn/api/v1/skills/trace-safe/evaluation") {
            return makeJsonResponse({
              code: 0,
              data: {
                userSummary: "Verified safe skill for daily use.",
                summary: "Internal raw summary",
                dimensions: {
                  adaptability: {
                    items: {
                      envCompatibility: { score: 4.8, reason: "Works across OS" },
                      errorHandling: { score: 5.0, userReason: "Graceful recovery" },
                    },
                    userReason: "Adapts cleanly across workspaces",
                    reason: "Raw adaptability reason",
                  },
                  trust: {
                    items: {
                      provenance: { score: 5.0 },
                      safety: { score: 5.0 },
                    },
                    reason: "No risky shell actions",
                  },
                },
              },
            });
          }
          if (url === "https://api.skillhub.cn/api/v1/download?slug=trace-trust-caution") {
            return new Response(makeSkillZip("trace-trust-caution"), { status: 200 });
          }
          if (url === "https://api.skillhub.cn/api/v1/skills/trace-trust-caution/evaluation") {
            return makeJsonResponse({
              code: 0,
              data: {
                dimensions: {
                  adaptability: { items: { a: { score: 5.0 } } },
                  trust: { items: { a: { score: 3.4 }, b: { score: 3.8 } } },
                },
              },
            });
          }
          if (url === "https://api.skillhub.cn/api/v1/download?slug=trace-trust-warning") {
            return new Response(makeSkillZip("trace-trust-warning"), { status: 200 });
          }
          if (url === "https://api.skillhub.cn/api/v1/skills/trace-trust-warning/evaluation") {
            return makeJsonResponse({
              code: 0,
              data: {
                dimensions: [
                  { name: "adaptability", items: { a: { score: 5.0 } } },
                  { name: "clarity", items: { a: { score: 5.0 } } },
                  { name: "trust", items: { a: { score: 2.5 } }, userReason: "Suspicious curl" },
                ],
              },
            });
          }
          return new Response("not found", { status: 404 });
        };

        const { marketplace } = yield* makeHarness({ fetch: mockFetch });

        const safePreview = yield* marketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "trace-safe",
            requestedSkill: "trace-safe",
          },
        });
        expect(safePreview.evaluation).toEqual({
          provider: "skillhub-trace",
          verdict: "safe",
          overallScore: 4.95,
          summary: "Verified safe skill for daily use.",
          dimensions: [
            {
              name: "adaptability",
              score: 4.9,
              reason: "Adapts cleanly across workspaces",
            },
            {
              name: "trust",
              score: 5,
              reason: "No risky shell actions",
            },
          ],
        });

        const cautionPreview = yield* marketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "trace-trust-caution",
            requestedSkill: "trace-trust-caution",
          },
        });
        expect(cautionPreview.evaluation).toMatchObject({
          provider: "skillhub-trace",
          overallScore: 4.3,
          verdict: "caution",
        });

        const warningPreview = yield* marketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "trace-trust-warning",
            requestedSkill: "trace-trust-warning",
          },
        });
        expect(warningPreview.evaluation).toMatchObject({
          provider: "skillhub-trace",
          overallScore: 4.17,
          verdict: "warning",
        });
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("deduplicates duplicate SkillHub top rankings while preserving first-seen order", () =>
    Effect.gen(function* () {
      const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
        const url = String(input);
        if (url === "https://api.skillhub.cn/api/skills/top") {
          return makeJsonResponse({
            code: 0,
            data: {
              skills: [
                {
                  slug: "anti-fraud",
                  name: "Anti Fraud Primary",
                  description: "First entry",
                  downloads: 9000,
                  verified: true,
                },
                {
                  slug: "parenting-expert",
                  name: "Parenting Expert Primary",
                  description: "First parenting entry",
                  downloads: 8000,
                  verified: true,
                },
                {
                  slug: "anti-fraud",
                  name: "Anti Fraud Duplicate",
                  description: "Duplicate entry",
                  downloads: 100,
                  verified: true,
                },
                {
                  slug: "code-review",
                  name: "Code Review",
                  description: "Third unique entry",
                  downloads: 7000,
                  verified: true,
                },
                {
                  slug: "parenting-expert",
                  name: "Parenting Expert Duplicate",
                  description: "Duplicate parenting entry",
                  downloads: 50,
                  verified: true,
                },
              ],
            },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const { marketplace } = yield* makeHarness({ fetch: mockFetch });
      const result = yield* marketplace.search({
        sourceId: "skillhub",
        page: 1,
        pageSize: 20,
      });
      expect(result.items.map((item) => item.slug)).toEqual([
        "anti-fraud",
        "parenting-expert",
        "code-review",
      ]);
      expect(result.items[0]?.name).toBe("Anti Fraud Primary");
      expect(result.items[1]?.name).toBe("Parenting Expert Primary");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "re-verifies source presence and enabled state before install without resurrecting deleted sources",
    () =>
      Effect.gen(function* () {
        const customZip = buildZip([
          {
            name: "SKILL.md",
            content: "---\nname: custom-guarded\ndescription: Custom guarded skill\n---\nBody\n",
          },
        ]);
        const skillHubZip = buildZip([
          {
            name: "SKILL.md",
            content: "---\nname: builtin-guarded\ndescription: Builtin guarded skill\n---\nBody\n",
          },
        ]);
        const manifestUrl = "http://127.0.0.1:43210/marketplace.json";
        const archiveUrl = "http://127.0.0.1:43210/custom-guarded.zip";

        const mockFetch: SkillMarketplaceArchive.MarketplaceFetchFn = async (input) => {
          const url = String(input);
          if (url === manifestUrl) {
            return makeJsonResponse({
              name: "Team Catalog",
              plugins: [
                {
                  name: "custom-guarded",
                  description: "Custom guarded skill",
                  source: { source: "url", url: archiveUrl },
                },
              ],
            });
          }
          if (url === archiveUrl) {
            return new Response(customZip, { status: 200 });
          }
          if (url === "https://api.skillhub.cn/api/v1/download?slug=builtin-guarded") {
            return new Response(skillHubZip, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        };

        const { envId, manager, marketplace } = yield* makeHarness({ fetch: mockFetch });
        yield* saveSource(manager, {
          id: "team-catalog",
          label: "Team Catalog",
          kind: "marketplace",
          enabled: true,
          executable: "",
          registry: manifestUrl,
        });

        const customPreview = yield* marketplace.preview({
          ref: {
            kind: "marketplace",
            sourceId: "team-catalog",
            locator: manifestUrl,
            requestedSkill: "custom-guarded",
            registry: manifestUrl,
          },
        });

        // 1. Disabling custom source after preview blocks install with source-disabled.
        yield* saveSource(manager, {
          id: "team-catalog",
          label: "Team Catalog",
          kind: "marketplace",
          enabled: false,
          executable: "",
          registry: manifestUrl,
        });
        const disabledResult = yield* marketplace
          .install({
            previewId: customPreview.previewId,
            expectedDigest: customPreview.digest,
            propagation: { mode: "local-only", originEnvironmentId: envId },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(disabledResult._tag).toBe("Failure");
        if (disabledResult._tag === "Failure") {
          expect(disabledResult.failure.reason).toBe("source-disabled");
        }

        // 2. Removing custom source after preview blocks install with not-found and never resurrects the source.
        yield* manager.mutate({ type: "source.remove", sourceId: "team-catalog" });
        yield* manager.drain;
        expect((yield* manager.snapshot).sources.some((s) => s.id === "team-catalog")).toBe(false);

        const deletedResult = yield* marketplace
          .install({
            previewId: customPreview.previewId,
            expectedDigest: customPreview.digest,
            propagation: { mode: "local-only", originEnvironmentId: envId },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(deletedResult._tag).toBe("Failure");
        if (deletedResult._tag === "Failure") {
          expect(deletedResult.failure.reason).toBe("not-found");
        }
        expect((yield* manager.snapshot).sources.some((s) => s.id === "team-catalog")).toBe(false);

        // 3. Disabling built-in SkillHub source after preview also blocks install with source-disabled.
        const builtinPreview = yield* marketplace.preview({
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "builtin-guarded",
            requestedSkill: "builtin-guarded",
          },
        });
        yield* saveSource(manager, {
          id: "skillhub",
          label: "Tencent SkillHub",
          kind: "skillhub",
          enabled: false,
          executable: "",
          registry: "https://api.skillhub.cn",
        });
        const builtinDisabled = yield* marketplace
          .install({
            previewId: builtinPreview.previewId,
            expectedDigest: builtinPreview.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          })
          .pipe(Effect.result);
        expect(builtinDisabled._tag).toBe("Failure");
        if (builtinDisabled._tag === "Failure") {
          expect(builtinDisabled.failure.reason).toBe("source-disabled");
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
