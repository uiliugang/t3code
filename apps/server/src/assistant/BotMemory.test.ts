import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BOT_MEMORY_HANDOFF_MAX_CHARS,
  BOT_MEMORY_MAX_PINNED,
  BOT_MEMORY_PINNED_BUDGET_CHARS,
  BotMemoryError,
  BotMemoryId,
  DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  MilestoneId,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type MilestoneEvent,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import {
  HttpClient,
  type HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TagService from "../tags/TagService.ts";
import * as TagStore from "../tags/TagStore.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as BotMemoryEmbeddingService from "./BotMemoryEmbeddingService.ts";
import * as BotMemoryEvolutionService from "./BotMemoryEvolutionService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotMemoryStore from "./BotMemoryStore.ts";
import * as BotMemorySyncService from "./BotMemorySyncService.ts";
import * as BotService from "./BotService.ts";
import * as BotWatchReactor from "./BotWatchReactor.ts";
import {
  applyMmr,
  buildCorpusTermStats,
  buildFts5OrQuery,
  detectCaptureSignal,
  detectCorrectionSignal,
  extractHandoffSearchQuery,
  extractReferencedLocalThreadIds,
  formatPinnedL0Text,
  hasNearDuplicateConflict,
  isCorrectionRelevantToMemory,
  parseLegacyMemoryMarkdown,
  redactSensitiveMemoryText,
  scoreMemoryItem,
  scoreMemoryItemDetailed,
  tokenizeMemoryQuery,
} from "./botMemoryScoring.ts";
import {
  cosineInt8,
  fuseHybridMemories,
  prescreenEmbeddings,
  quantizeEmbeddingInt8,
} from "./botMemoryVector.ts";

const ENV_ID = EnvironmentId.make("env:bot-memory-test");

function makeTestLayers(options?: {
  readonly settings?: Partial<ServerSettingsType>;
  readonly baseDir?: string;
  readonly runnerReply?: (prompt: string) => unknown;
  readonly localOnnxLoader?: BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"];
  readonly httpClient?: HttpClient.HttpClient;
  readonly projectMap?: ReadonlyMap<
    ProjectId,
    {
      readonly id: ProjectId;
      readonly workspaceRoot: string;
      readonly repositoryIdentity?:
        | {
            readonly canonicalKey: string;
            readonly origin: string | null;
          }
        | null
        | undefined;
    }
  >;
  readonly messagesByThread?: ReadonlyMap<
    ThreadId,
    ReadonlyArray<{
      readonly id: MessageId;
      readonly role: "user" | "assistant";
      readonly text: string;
    }>
  >;
  readonly projectByThread?: ReadonlyMap<ThreadId, ProjectId>;
}) {
  const effectiveSettings: ServerSettingsType = {
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botAutoMemoryCapture: true,
    botThreadMemoryHandoff: "router_decides",
    textGenerators: {
      ...DEFAULT_SERVER_SETTINGS.textGenerators,
      "test-gen": {
        enabled: true,
        kind: "openaiCompatible",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKeySecret: null,
        models: [{ slug: "fast-model", name: "Fast" }],
      },
    } as ServerSettingsType["textGenerators"],
    textGenerationModelSelection: {
      instanceId: "test-gen" as ServerSettingsType["textGenerationModelSelection"]["instanceId"],
      model: "fast-model",
    },
    ...options?.settings,
  };

  const baseDir = options?.baseDir ?? "/tmp/t3-bot-memory-test-nonexistent";

  const configLayer = ServerConfig.layerTest(baseDir, baseDir);
  const settingsLayer = ServerSettings.layerTest(effectiveSettings);

  const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getDescriptor: Effect.succeed({
      environmentId: ENV_ID,
      label: "Test Host",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {},
    }),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

  const projectLayer =
    options?.projectMap === undefined
      ? Layer.empty
      : Layer.succeed(ProjectService.ProjectService, {
          getById: (id: ProjectId) => {
            const found = options.projectMap!.get(id);
            if (found === undefined) return Effect.succeedNone;
            return Effect.succeedSome({
              ...found,
              title: String(id),
              repositoryIdentity: found.repositoryIdentity ?? null,
            });
          },
        } as unknown as ProjectService.ProjectService["Service"]);

  const textGenLayer =
    options?.runnerReply === undefined
      ? Layer.empty
      : Layer.succeed(TextGenerators.TextGenerators, {
          runner: () =>
            Effect.succeed((request: { readonly prompt: string }) =>
              Effect.succeed(options.runnerReply!(request.prompt)),
            ),
        } as unknown as TextGenerators.TextGenerators["Service"]);

  const projectionLayer =
    options?.messagesByThread === undefined && options?.projectByThread === undefined
      ? Layer.empty
      : Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadShell: (threadId: ThreadId) => {
            const projectId = options?.projectByThread?.get(threadId);
            return Effect.succeed(projectId === undefined ? null : { id: threadId, projectId });
          },
          getThreadRecords: (threadId: ThreadId) =>
            Effect.gen(function* () {
              const msgs = options?.messagesByThread?.get(threadId) ?? [];
              const now = yield* DateTime.now;
              return {
                messages: msgs.map((m, i) => ({
                  id: m.id,
                  role: m.role,
                  text: m.text,
                  createdAt: DateTime.add(now, { seconds: i }),
                })),
              };
            }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]);

  const sqlite = SqlitePersistence.layerMemory;
  const tagLayer = TagService.layer.pipe(
    Layer.provide(TagStore.layer),
    Layer.provide(envLayer),
    Layer.provide(sqlite),
  );

  const embeddingLayer = BotMemoryEmbeddingService.layer.pipe(
    Layer.provide(
      options?.localOnnxLoader !== undefined
        ? Layer.succeed(BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader, options.localOnnxLoader)
        : Layer.empty,
    ),
    Layer.provide(
      options?.httpClient !== undefined
        ? Layer.succeed(HttpClient.HttpClient, options.httpClient)
        : Layer.empty,
    ),
    Layer.provide(settingsLayer),
    Layer.provide(configLayer),
    Layer.provide(NodeServices.layer),
  );

  const storeLayer = BotMemoryStore.layer.pipe(Layer.provide(sqlite));
  const serviceLayer = BotMemoryService.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(tagLayer),
    Layer.provideMerge(embeddingLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provide(envLayer),
    Layer.provide(configLayer),
    Layer.provide(projectLayer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
  return BotMemoryEvolutionService.layer.pipe(
    Layer.provideMerge(serviceLayer),
    Layer.provide(settingsLayer),
    Layer.provide(envLayer),
    Layer.provide(configLayer),
    Layer.provide(textGenLayer),
    Layer.provide(projectionLayer),
    Layer.provide(NodeServices.layer),
  );
}

function makeSeededVector(seed: number, dim = 384): Float32Array {
  let state = seed >>> 0;
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state / 0x80000000 - 1;
  }
  return out;
}

function float32Cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom <= 1e-12 ? 0 : dot / denom;
}

function makeBlockUnitVector(
  weights: ReadonlyArray<readonly [number, number]>,
  dim = 384,
  blockSize = 16,
): Float32Array {
  const out = new Float32Array(dim);
  const entry = 1 / Math.sqrt(blockSize);
  for (const [blockIndex, weight] of weights) {
    const start = blockIndex * blockSize;
    for (let i = 0; i < blockSize; i += 1) {
      out[start + i] = (out[start + i] ?? 0) + weight * entry;
    }
  }
  return out;
}

describe("BotMemoryService & BotMemoryEvolutionService", () => {
  it.effect("refreshes cached lexical matches after summary and detail edits", () =>
    Effect.gen(function* () {
      const memory = yield* BotMemoryService.BotMemoryService;
      const created = yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        kind: "fact",
        summary: "quartz",
        detail: "basalt",
      });
      const id = created.item!.id;
      const hits = (query: string) =>
        memory.search({ query }).pipe(Effect.map(({ items }) => items.map((item) => item.id)));
      assert.deepStrictEqual(yield* hits("quartz"), [id]);
      yield* memory.mutate({ action: "update", id, summary: "granite" });
      assert.deepStrictEqual(yield* hits("quartz"), []);
      assert.deepStrictEqual(yield* hits("granite"), [id]);
      assert.deepStrictEqual(yield* hits("basalt"), [id]);
      yield* memory.mutate({ action: "update", id, detail: "slate" });
      assert.deepStrictEqual(yield* hits("basalt"), []);
      assert.deepStrictEqual(yield* hits("slate"), [id]);
    }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "isolates repo/tag scopes with 0% cross-repo leakage and supports CJK 2-char + short ASCII queries",
    () =>
      Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;
        const tags = yield* TagService.TagService;

        const mobileTag = yield* tags.create({
          name: TrimmedNonEmptyString.make("Mobile"),
          color: "blue",
        });

        const repoA = "github.com/acme/alpha";
        const repoB = "github.com/acme/beta";

        yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "preference",
          summary: "PR 标题和正文默认使用简体中文，保持 conventional commit 前缀",
          pinned: true,
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "repo",
          scopeKey: repoA,
          kind: "lesson",
          summary: "在 alpha 仓库跑类型和单测必须使用 vp run check，避免直接跑 vp check",
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "repo",
          scopeKey: repoB,
          kind: "lesson",
          summary: "beta 仓库发版前需要跳过旧版 Android 模拟器冷启动单测",
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "tag",
          scopeKey: String(mobileTag.id),
          kind: "lesson",
          summary: "移动端验收时同一时间只允许一个会话占用 Android 模拟器 Pixel_API_36",
        });

        // Query inside repoA for CJK 2-char "单测": hits repoA lesson, MUST NOT leak repoB!
        const alphaUnitTest = yield* memory.search({
          query: "单测",
          repositoryKey: repoA,
          tagIds: [mobileTag.id],
        });
        assert.isTrue(alphaUnitTest.items.some((item) => item.scopeKey === repoA));
        assert.isFalse(alphaUnitTest.items.some((item) => item.scopeKey === repoB));

        // Query for short ASCII token "PR" + Chinese: hits global preference
        const prQuery = yield* memory.search({
          query: "PR 简体中文",
          repositoryKey: repoA,
        });
        assert.isTrue(prQuery.items.some((item) => item.summary.includes("简体中文")));

        // Query inside repoA + mobileTag for "Android 模拟器": hits tag lesson
        const tagQuery = yield* memory.search({
          query: "Android 模拟器",
          repositoryKey: repoA,
          tagIds: [mobileTag.id],
        });
        assert.isTrue(tagQuery.items.some((item) => item.scopeKind === "tag"));
        assert.isFalse(tagQuery.items.some((item) => item.scopeKey === repoB));

        // Unrelated small-talk query abstains cleanly with 0 results (no noise injection!)
        const smallTalk = yield* memory.search({
          query: "今天中午吃什么拉面",
          repositoryKey: repoA,
        });
        assert.strictEqual(smallTalk.items.length, 0);
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "enforces L0 pin cap, handoff char/item budgets, off/router_decides/auto modes, and secret redaction",
    () =>
      Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;

        // Redacts secrets before storing
        const createdSecret = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "不要泄露 sk-1234567890abcdefghijklmnop 和 ghp_1234567890abcdefghij",
        });
        assert.isNotNull(createdSecret.item);
        assert.notInclude(createdSecret.item!.summary, "sk-1234567890");
        assert.notInclude(createdSecret.item!.summary, "ghp_1234567890");
        assert.include(createdSecret.item!.summary, "[REDACTED_API_KEY]");

        // Pin 7 distinct items -> hard cap keeps at most BOT_MEMORY_MAX_PINNED (5)
        const createdIds = [];
        for (let i = 1; i <= 7; i += 1) {
          const res = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: `核心铁律编号 ${i}：执行多仓库任务必须保持精简与边界清晰 (${"x".repeat(80)})`,
            pinned: true,
          });
          createdIds.push(res.item!.id);
        }

        const l0 = yield* memory.getL0Summary();
        assert.isAtMost(l0.pinnedItems.length, BOT_MEMORY_MAX_PINNED);
        const l0Text = formatPinnedL0Text(l0);
        assert.isAtMost(l0Text.length, BOT_MEMORY_PINNED_BUDGET_CHARS);

        // Router-selected handoff pack caps items and chars strictly
        const packed = yield* memory.packForHandoff({
          ids: createdIds.slice(0, 4),
          mode: "router_selected",
        });
        assert.isFalse(packed.disabled);
        assert.isAtMost(packed.itemCount, 4);
        assert.isAtMost(packed.charCount, BOT_MEMORY_HANDOFF_MAX_CHARS);
        assert.include(packed.block, "<bot_memory_handoff");
        assert.include(packed.block, 'trust="background"');

        // In router_decides mode, mode: "auto" stays disabled so threads are not silently bloated
        const autoAttempt = yield* memory.packForHandoff({
          query: "核心铁律编号",
          mode: "auto",
        });
        assert.isTrue(autoAttempt.disabled);
        assert.strictEqual(autoAttempt.block, "");
      }).pipe(
        Effect.provide(makeTestLayers({ settings: { botThreadMemoryHandoff: "router_decides" } })),
      ),
  );

  it.effect(
    "imports legacy MEMORY.md idempotently on first access while skipping starter placeholders",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped();
        const botDir = path.join(tmpDir, "bot");
        yield* fs.makeDirectory(botDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(botDir, "MEMORY.md"),
          [
            "# Bot Memory",
            "",
            "Persistent coordination notes, user preferences, and active fleet context.",
            "",
            "## Preferences",
            "- (Record user communication preferences, default repositories, and conventions here.)",
            "- PR 评论保持简短直给",
            "",
            "## Lessons",
            "- 禁止在夜间发版后自动重启本机桌面端",
          ].join("\n"),
        );

        const testLayer = makeTestLayers({ baseDir: tmpDir });
        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const first = yield* memory.list({});
          assert.strictEqual(first.items.length, 2);
          assert.isTrue(
            first.items.some((i) => i.kind === "preference" && i.summary.includes("简短")),
          );
          assert.isTrue(
            first.items.some((i) => i.kind === "lesson" && i.summary.includes("桌面端")),
          );

          // Second call stays idempotent
          yield* memory.ensureLegacyImported();
          const second = yield* memory.list({});
          assert.strictEqual(second.items.length, 2);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "runs Perception Gate capture, write-time supersession, outcome feedback auto-pause, lane recovery capture, and Dream consolidation",
    () =>
      Effect.gen(function* () {
        const repoKey = "github.com/acme/t3code";
        const projectId = ProjectId.make("proj:t3code");
        const botThreadId = ThreadId.make("bot:main");
        const codingThreadId = ThreadId.make("thread:fix-1");

        let nextLlmReply: unknown = { operations: [] };
        const layer = makeTestLayers({
          runnerReply: () => nextLlmReply,
          projectMap: new Map([
            [
              projectId,
              {
                id: projectId,
                workspaceRoot: "/work/t3code",
                repositoryIdentity: { canonicalKey: repoKey, origin: `https://${repoKey}.git` },
              },
            ],
          ]),
          messagesByThread: new Map([
            [
              botThreadId,
              [
                {
                  id: MessageId.make("m1"),
                  role: "user",
                  text: "以后提交 PR 一律先跑 ponytail-review 且达到 0 P2+ 再进入验收",
                },
                {
                  id: MessageId.make("m2"),
                  role: "assistant",
                  text: "好的，已记住这条规范。",
                },
              ],
            ],
          ]),
        });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const store = yield* BotMemoryStore.BotMemoryStore;
          const evolution = yield* BotMemoryEvolutionService.BotMemoryEvolutionService;

          // 1) Initial memory captured via Perception Gate
          const oldPkgRule = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: "前端包管理默认使用 npm install",
            trust: "bot_observed",
          });

          // 2) Write-time supersession when user changes preference
          nextLlmReply = {
            operations: [
              {
                op: "supersede",
                targetId: String(oldPkgRule.item!.id),
                summary: "前端包管理改用 vp / pnpm，不再使用 npm install",
                confidence: 0.95,
              },
            ],
          };
          const superseded = yield* evolution.captureFromConversation({
            threadId: botThreadId,
            runId: RunId.make("run:1"),
            userText: "以后不要用 npm install 了，统一改用 vp / pnpm",
            assistantText: "明白，后续统一用 vp / pnpm。",
          });
          assert.isTrue(superseded.ran);
          assert.strictEqual(superseded.supersededCount, 1);

          const afterSupersede = yield* memory.search({ query: "包管理 pnpm npm" });
          assert.strictEqual(afterSupersede.items.length, 1);
          assert.include(afterSupersede.items[0]!.summary, "vp / pnpm");

          // 3) Outcome feedback auto-pauses repeatedly contradicted bot_observed memory
          const badObservation = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "默认总是自动合并所有草稿 PR",
            trust: "bot_observed",
          });
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          yield* store.recordRecall({
            logId: "log-1",
            threadId: botThreadId,
            memoryIds: [badObservation.item!.id],
            channel: "search",
            nowIso,
          });
          nextLlmReply = { operations: [] };
          for (let round = 0; round < 3; round += 1) {
            yield* evolution.captureFromConversation({
              threadId: botThreadId,
              userText: "不对，不要这样自动合并草稿 PR！",
              assistantText: "抱歉，我停止自动合并。",
            });
          }
          const reloadedBad = yield* memory.get(badObservation.item!.id);
          assert.strictEqual(reloadedBad?.status, "paused");

          // 4) Lane recovery extracts repo-scoped lesson
          nextLlmReply = {
            operations: [
              {
                op: "add",
                scopeKind: "repo",
                scopeKey: repoKey,
                kind: "lesson",
                summary: "修改 MCP 工具描述后必须验证 AgentContextBudget.test.ts 未超字节预算",
                confidence: 0.92,
              },
            ],
          };
          const recovery = yield* evolution.captureFromLaneRecovery({
            targetThreadId: codingThreadId,
            projectId,
            threadTitle: "Add bot memory tool",
            faultSummary: "CI failed on AgentContextBudget mcpToolListJsonBytes",
            resolutionSummary:
              "Annotated tool with botCallersOnly to keep coding thread budget at 0 bytes.",
          });
          assert.strictEqual(recovery.addedCount, 1);

          // 5) Pre-compaction flush captures unsaved Router Bot preferences
          nextLlmReply = {
            operations: [
              {
                op: "add",
                scopeKind: "global",
                kind: "preference",
                summary: "所有 PR 进入验收前必须完成 ponytail-review 且达到 0 P2+",
                confidence: 0.95,
              },
            ],
          };
          const flushed = yield* evolution.flushBeforeBotCompaction(botThreadId);
          assert.strictEqual(flushed.addedCount, 1);

          // 6) Dream consolidation promotes episode -> lesson and surfaces suggestedSkill
          const ep = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: repoKey,
            kind: "episode",
            summary: "多次在发版后检查 nightly.json 与 17 项发布产物完整性",
            trust: "bot_observed",
          });
          nextLlmReply = {
            merges: [],
            promotions: [
              {
                sourceId: String(ep.item!.id),
                newKind: "lesson",
                summary:
                  "Nightly 发版后需核对 nightly.json 与完整产物清单，且不自动重启本机 Desktop",
              },
            ],
            archiveIds: [],
            suggestedSkills: [
              {
                title: "Nightly release verification",
                summary: "Verify workflow artifacts and nightly.json feed after nightly release.",
                sourceMemoryIds: [String(ep.item!.id)],
              },
            ],
          };
          const dream = yield* evolution.runDream({ force: true });
          assert.isTrue(dream.ran);
          assert.strictEqual(dream.promotedCount, 1);
          assert.strictEqual(dream.suggestedSkills.length, 1);
          const promotedItem = yield* memory.get(ep.item!.id);
          assert.strictEqual(promotedItem?.kind, "lesson");
        }).pipe(Effect.provide(layer));
      }),
  );

  it("parses legacy markdown and redacts sensitive tokens deterministically", () => {
    const parsed = parseLegacyMemoryMarkdown(
      "# Bot Memory\n## Preferences\n- Always reply in Chinese\n## Active Initiatives\n- Track PR #702\n",
    );
    assert.strictEqual(parsed.length, 2);
    assert.strictEqual(parsed[0]!.kind, "preference");
    assert.strictEqual(parsed[1]!.kind, "episode");

    const cleaned = redactSensitiveMemoryText(
      "token=Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
    );
    assert.notInclude(cleaned, "eyJhbGci");
  });

  it("quantizes 384-dim embeddings to Int8 accurately, handles sliced buffers, and rejects dimension mismatches", () => {
    for (let pair = 0; pair < 10; pair += 1) {
      const a = makeSeededVector(100 + pair * 31, 384);
      const b = makeSeededVector(200 + pair * 47, 384);
      const qa = quantizeEmbeddingInt8(a);
      const qb = quantizeEmbeddingInt8(b);
      const expected = float32Cosine(a, b);
      const actual = cosineInt8(qa, qb);
      assert.isBelow(Math.abs(actual - expected), 0.015);
    }

    const vecA = makeSeededVector(999, 384);
    const vecB = makeSeededVector(1234, 384);
    const qa = quantizeEmbeddingInt8(vecA);
    const qb = quantizeEmbeddingInt8(vecB);
    const padded = new Uint8Array(qa.bytes.byteLength + 32);
    padded.set(qa.bytes, 17);
    const slicedView = padded.subarray(17, 17 + qa.bytes.byteLength);
    assert.strictEqual(slicedView.byteOffset, 17);
    assert.strictEqual(cosineInt8({ ...qa, bytes: slicedView }, qb), cosineInt8(qa, qb));

    const shortQ = quantizeEmbeddingInt8(makeSeededVector(7, 128));
    assert.strictEqual(cosineInt8(qa, shortQ), 0);
    assert.strictEqual(
      cosineInt8(
        { bytes: new Uint8Array(0), dim: 0, scale: 1 },
        { bytes: new Uint8Array(0), dim: 0, scale: 1 },
      ),
      0,
    );
  });

  it.effect(
    "supports local_onnx hybrid RRF recall, strict scope isolation, e5 prefixes, and split-track z-score gating",
    () =>
      Effect.gen(function* () {
        const repoA = "github.com/acme/repo-a";
        const repoB = "github.com/acme/repo-b";
        const seenQueries: Array<string> = [];
        const seenPassages: Array<string> = [];

        // Share block 0 as an anisotropic e5 hub; keep dog on private block 1 and reserve block 23 for damping.
        const dogHub = 0.83;
        const dogVector = makeBlockUnitVector([
          [0, dogHub],
          [1, Math.sqrt(1 - dogHub * dogHub)],
        ]);
        const dogQueryVector = makeBlockUnitVector([
          [0, 0.94],
          [1, 0.23],
          [23, Math.sqrt(1 - 0.94 * 0.94 - 0.23 * 0.23)],
        ]);
        const flatAnisotropicQuery = makeBlockUnitVector([[0, 1]]);
        const bgSummaries: ReadonlyArray<{
          readonly scopeKind: "global" | "repo";
          readonly scopeKey?: string;
          readonly kind: "episode" | "lesson";
          readonly summary: string;
        }> = [
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #0：季度复盘会议纪要整理完成",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #1：CI 缓存命中率周报统计归档",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #2：监控告警阈值调优记录备份",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #3：研发环境网络代理切换备忘",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #4：依赖库安全漏洞扫描清单存档",
          },
          {
            scopeKind: "global",
            kind: "episode",
            summary: "背景笔记 #5：灰度发布回滚演练时间表留档",
          },
          {
            scopeKind: "repo",
            scopeKey: repoA,
            kind: "lesson",
            summary: "背景笔记 #6：Alpha 构建流水线并行度参数说明",
          },
          {
            scopeKind: "repo",
            scopeKey: repoA,
            kind: "lesson",
            summary: "背景笔记 #7：Alpha 前端打包体积基线分析结论",
          },
          {
            scopeKind: "repo",
            scopeKey: repoA,
            kind: "lesson",
            summary: "背景笔记 #8：Alpha 接口限流熔断策略配置备注",
          },
          {
            scopeKind: "repo",
            scopeKey: repoB,
            kind: "lesson",
            summary: "背景笔记 #9：Beta 私有结算任务对账窗口约束",
          },
        ];

        const bgVectors = Array.from({ length: bgSummaries.length }, (_, idx) => {
          const hub = 0.83;
          return makeBlockUnitVector([
            [0, hub],
            [idx + 2, Math.sqrt(1 - hub * hub)],
          ]);
        });

        const passageTextToVector = (rawText: string): Float32Array => {
          if (rawText.includes("豆包") || rawText.includes("秘密内部代号")) {
            return dogVector;
          }
          const match = /背景笔记 #(\d+)/.exec(rawText);
          const idx = match ? Number(match[1]) : 0;
          return bgVectors[idx % bgVectors.length]!;
        };

        const loader: BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"] = {
          embed: (input) =>
            Effect.sync(() => {
              assert.strictEqual(input.modelId, "Xenova/multilingual-e5-small");
              return input.texts.map((text) => {
                if (text.startsWith("query: ")) {
                  seenQueries.push(text);
                  const q = text.slice("query: ".length);
                  return q.includes("pet dog") ? dogQueryVector : flatAnisotropicQuery;
                }
                seenPassages.push(text);
                return passageTextToVector(text);
              });
            }),
        };

        const testLayer = makeTestLayers({
          settings: {
            botThreadMemoryHandoff: "auto",
            botMemoryEmbedding: {
              ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
              mode: "local_onnx",
              localModelId: "Xenova/multilingual-e5-small",
            },
          },
          localOnnxLoader: loader,
        });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;

          const dogMemory = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "用户养了一只叫豆包的柴犬",
          });
          // Identical vector in repoB verifies scope isolation never leaks across repos.
          const repoBLeak = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: repoB,
            kind: "fact",
            summary: "秘密内部代号是豆包同向量条目",
          });
          for (const entry of bgSummaries) {
            yield* memory.mutate({
              action: "create",
              scopeKind: entry.scopeKind,
              ...(entry.scopeKey !== undefined ? { scopeKey: entry.scopeKey } : {}),
              kind: entry.kind,
              summary: entry.summary,
            });
          }

          const totalActive = 12;
          const reindexed = yield* memory.mutate({ action: "reindex", force: false });
          assert.strictEqual(reindexed.embeddingStatus?.state, "ready");
          assert.strictEqual(reindexed.embeddingStatus?.indexedCount, totalActive);
          assert.strictEqual(reindexed.embeddingStatus?.pendingCount, 0);
          assert.include(seenPassages, "passage: 用户养了一只叫豆包的柴犬");
          assert.isTrue(seenPassages.every((text) => text.startsWith("passage: ")));

          const listed = yield* memory.list({});
          assert.deepStrictEqual(listed.embeddingStatus, reindexed.embeddingStatus);

          seenQueries.length = 0;
          const routerHit = yield* memory.search({
            query: "what is the pet dog name",
            repositoryKey: repoA,
            gateMode: "router",
          });
          assert.deepStrictEqual(seenQueries, ["query: what is the pet dog name"]);
          assert.isTrue(routerHit.items.some((item) => item.id === dogMemory.item!.id));
          assert.isFalse(routerHit.items.some((item) => item.id === repoBLeak.item!.id));
          assert.isFalse(routerHit.items.some((item) => item.scopeKey === repoB));

          const flatAuto = yield* memory.packForHandoff({
            mode: "auto",
            query: "明天天气怎么样",
            repositoryKey: repoA,
          });
          assert.isFalse(flatAuto.disabled);
          assert.strictEqual(flatAuto.itemCount, 0);
          assert.strictEqual(flatAuto.block, "");

          const spikeAuto = yield* memory.packForHandoff({
            mode: "auto",
            query: "what is the pet dog name",
            repositoryKey: repoA,
          });
          assert.isFalse(spikeAuto.disabled);
          assert.isAtLeast(spikeAuto.itemCount, 1);
          assert.include(spikeAuto.memoryIds, dogMemory.item!.id);
          assert.notInclude(spikeAuto.memoryIds, repoBLeak.item!.id);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "preserves 4-tier scope priority, rejects anisotropic noise & entity-conflict vector resurrection, promotes strong semantic outliers, and scans >2,000 embeddings without truncation",
    () =>
      Effect.gen(function* () {
        const repoKey = "github.com/acme/hybrid-fix";
        const tagId = "tag:hybrid-fix" as unknown as Parameters<
          BotMemoryService.BotMemoryService["Service"]["search"]
        >[0]["tagIds"] extends ReadonlyArray<infer T> | undefined
          ? T
          : never;

        // Shared anisotropic e5-style hub (~0.78 baseline) with dedicated orthogonal concept blocks.
        const hub = 0.885;
        const makeAnisoVec = (block: number, hubOverride = hub) =>
          makeBlockUnitVector([
            [0, hubOverride],
            [block, Math.sqrt(Math.max(0, 1 - hubOverride * hubOverride))],
          ]);

        // Noisy negative query: cosines cluster around ~0.785 with a tiny +0.025 wiggle (0.810) that
        // previously produced fake z > 2.5 when std collapsed to ~0.008.
        const noisyNegQueryVec = makeBlockUnitVector([
          [0, 0.888],
          [19, 0.055],
          [23, Math.sqrt(1 - 0.888 * 0.888 - 0.055 * 0.055)],
        ]);
        const proxyConflictQueryVec = makeBlockUnitVector([
          [0, 0.9],
          [2, 0.43],
          [23, Math.sqrt(1 - 0.9 * 0.9 - 0.43 * 0.43)],
        ]);
        const prefSemanticQueryVec = makeBlockUnitVector([
          [0, 0.9],
          [3, 0.43],
          [23, Math.sqrt(1 - 0.9 * 0.9 - 0.43 * 0.43)],
        ]);
        const scopeProbeVec = makeAnisoVec(4);
        const needleVec = makeAnisoVec(5);
        const needleQueryVec = makeBlockUnitVector([
          [0, 0.9],
          [5, 0.43],
          [23, Math.sqrt(1 - 0.9 * 0.9 - 0.43 * 0.43)],
        ]);

        const loader: BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"] = {
          embed: (input) =>
            Effect.sync(() =>
              input.texts.map((text) => {
                if (text.startsWith("query: ")) {
                  const q = text.slice("query: ".length);
                  if (q.includes("port 9999") || q.includes("30-gallon")) {
                    return proxyConflictQueryVec;
                  }
                  if (q.includes("weekend recipe")) return prefSemanticQueryVec;
                  if (q.includes("alpha_hybrid_scope")) return scopeProbeVec;
                  if (q.includes("oldest needle beyond 2000")) return needleQueryVec;
                  return noisyNegQueryVec;
                }
                if (text.includes("127.0.0.1:7890") || text.includes("20-gallon")) {
                  return makeAnisoVec(2);
                }
                if (text.includes("低脂生酮三文鱼")) return makeAnisoVec(3);
                if (text.includes("alpha_hybrid_scope")) return scopeProbeVec;
                if (text.includes("深层冷启动档案")) return needleVec;
                const match = /aniso-bg-(\d+)/.exec(text);
                const idx = match ? Number(match[1]) : 0;
                // Spread background hub slightly (0.87..0.89) with one noisy +0.026 bump on block 19 (~0.81, raw z > 3).
                if (idx === 0) return makeAnisoVec(19, hub);
                return makeAnisoVec(6 + (idx % 12), 0.875 + (idx % 5) * 0.003);
              }),
            ),
        };

        const testLayer = makeTestLayers({
          settings: {
            botThreadMemoryHandoff: "auto",
            botMemoryEmbedding: {
              ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
              mode: "local_onnx",
              localModelId: "Xenova/multilingual-e5-small",
            },
          },
          localOnnxLoader: loader,
        });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const store = yield* BotMemoryStore.BotMemoryStore;

          // 1) 4-tier scope priority in deliberately scrambled insertion order (global, env, tag, repo).
          const sharedSummary = "多作用域熔断阈值配置 alpha_hybrid_scope 统一标准";
          yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "lesson",
            summary: sharedSummary,
          });
          yield* memory.mutate({
            action: "create",
            scopeKind: "env",
            kind: "lesson",
            summary: sharedSummary,
          });
          yield* memory.mutate({
            action: "create",
            scopeKind: "tag",
            scopeKey: String(tagId),
            kind: "lesson",
            summary: sharedSummary,
          });
          yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: repoKey,
            kind: "lesson",
            summary: sharedSummary,
          });

          // 2) Entity-conflict candidates with extreme vector similarity that MUST NOT resurrect.
          const proxy7890 = yield* memory.mutate({
            action: "create",
            scopeKind: "env",
            kind: "fact",
            summary: "本机开发代理端口为 127.0.0.1:7890",
          });
          const tank20 = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "Home aquarium has a 20-gallon tank with tropical plants",
          });

          // 3) Pure semantic preference outlier vs weak generic-word lexical distractor.
          const strongPref = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: "平时晚餐严格执行低脂生酮三文鱼高蛋白饮食",
          });
          const weakLexicalDistractor = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "episode",
            summary: "aniso-bg-1 weekend notes mentioning recipe ideas from a generic newsletter",
          });

          for (let i = 0; i < 16; i += 1) {
            yield* memory.mutate({
              action: "create",
              scopeKind: "global",
              kind: "fact",
              summary: `aniso-bg-${i} 背景归档条目编号 ${i} 常规巡检状态正常`,
            });
          }
          yield* memory.mutate({ action: "reindex", force: true });

          // Assert 1: Hybrid strictly preserves env > repo > tag > global without 1.0 truncation.
          const prioSearch = yield* memory.search({
            query: "alpha_hybrid_scope 熔断阈值",
            repositoryKey: repoKey,
            tagIds: [tagId],
            gateMode: "router",
            limit: 4,
          });
          assert.deepStrictEqual(
            prioSearch.items.map((item) => item.scopeKind),
            ["env", "repo", "tag", "global"],
          );
          assert.isAbove(prioSearch.items[0]!.score ?? 0, prioSearch.items[1]!.score ?? 0);
          assert.isAbove(prioSearch.items[1]!.score ?? 0, prioSearch.items[2]!.score ?? 0);
          assert.isAbove(prioSearch.items[2]!.score ?? 0, prioSearch.items[3]!.score ?? 0);

          // Assert 1b: Strong semantic preference outlier outranks weak generic lexical distractor.
          const prefSearch = yield* memory.search({
            query: "suggest a healthy weekend recipe for dinner tonight",
            gateMode: "router",
            limit: 3,
          });
          assert.strictEqual(prefSearch.items[0]?.id, strongPref.item!.id);
          assert.notStrictEqual(prefSearch.items[0]?.id, weakLexicalDistractor.item!.id);

          // Assert 2a: Anisotropic ~0.78 baseline noise with tiny std abstains cleanly in router & auto modes.
          const negRouter = yield* memory.search({
            query: "明天天气预报适合带伞出门吗",
            repositoryKey: repoKey,
            tagIds: [tagId],
            gateMode: "router",
          });
          assert.strictEqual(negRouter.items.length, 0);
          const negAuto = yield* memory.search({
            query: "明天天气预报适合带伞出门吗",
            repositoryKey: repoKey,
            tagIds: [tagId],
            gateMode: "auto",
          });
          assert.strictEqual(negAuto.items.length, 0);

          // Assert 2b: Sparse numeric/entity conflict is NEVER resurrected by pure vector bypass.
          const portConflict = yield* memory.search({
            query: "local proxy port 9999 configuration",
            repositoryKey: repoKey,
            gateMode: "router",
          });
          assert.isFalse(portConflict.items.some((item) => item.id === proxy7890.item!.id));

          const tankConflict = yield* memory.search({
            query: "How many fish are in my 30-gallon tank?",
            gateMode: "router",
          });
          assert.isFalse(tankConflict.items.some((item) => item.id === tank20.item!.id));

          // Assert 2c: Low-baseline isotropic vector space still recalls cleanly in router mode.
          const isoQuery = quantizeEmbeddingInt8(makeBlockUnitVector([[0, 1]]));
          const isoNowIso = IsoDateTime.make("2026-12-27T00:00:00.000Z");
          const isoCandidates = Array.from({ length: 8 }, (_, idx) => ({
            item: {
              id: BotMemoryId.make(`iso-${idx}`),
              scopeKind: "global" as const,
              scopeKey: "global",
              kind: "fact" as const,
              summary: `Isotropic item ${idx}`,
              detail: "",
              pinned: false,
              status: "active" as const,
              supersededBy: null,
              trust: "user_explicit" as const,
              confidence: 0.9,
              recallCount: 0,
              helpfulCount: 0,
              contradictedCount: 0,
              lastRecalledAt: null,
              sourceThreadId: null,
              sourceRunId: null,
              sourceEnvironmentId: ENV_ID,
              propagationPolicy: "local-only" as const,
              createdAt: isoNowIso,
              updatedAt: isoNowIso,
              deletedAt: null,
            },
            sparseScore: 0,
            embedding: {
              model: "openai_compatible:test",
              ...quantizeEmbeddingInt8(
                idx === 3
                  ? makeBlockUnitVector([
                      [0, 0.65],
                      [1, Math.sqrt(1 - 0.65 * 0.65)],
                    ])
                  : makeBlockUnitVector([[idx + 2, 1]]),
              ),
            },
          }));
          const isoRes = fuseHybridMemories({
            candidates: isoCandidates,
            queryEmbedding: isoQuery,
            activeModelId: "openai_compatible:test",
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
          });
          assert.strictEqual(isoRes[0]?.item.id, BotMemoryId.make("iso-3"));

          // Assert 3: >2,000 active rows scan without truncation; oldest zero-overlap needle is recalled #1.
          const modelId = "local_onnx:Xenova/multilingual-e5-small";
          const now = yield* DateTime.now;
          const oldestDateTime = DateTime.subtract(now, { seconds: 3_000 });
          const baseMs = DateTime.toEpochMillis(oldestDateTime);
          const oldestId = BotMemoryId.make("needle-oldest-row-0");
          const oldestIso = IsoDateTime.make(DateTime.formatIso(oldestDateTime));
          const qNeedle = quantizeEmbeddingInt8(needleVec);
          const qBg = quantizeEmbeddingInt8(makeAnisoVec(12, hub));

          yield* store.insert({
            id: oldestId,
            scopeKind: "global",
            scopeKey: "global",
            kind: "fact",
            summary: "深层冷启动档案：零词面重叠的远古目标记录",
            detail: "",
            pinned: false,
            status: "active",
            supersededBy: null,
            trust: "user_explicit",
            confidence: 0.9,
            sourceThreadId: null,
            sourceRunId: null,
            sourceEnvironmentId: ENV_ID,
            propagationPolicy: "local-only",
            hlcPhysicalMs: baseMs,
            hlcLogical: 0,
            hlcEnvironmentId: ENV_ID,
            nowIso: oldestIso,
          });
          yield* store.updateEmbedding({
            id: oldestId,
            model: modelId,
            dim: qNeedle.dim,
            bytes: qNeedle.bytes,
            scale: qNeedle.scale,
            nowIso: oldestIso,
          });

          for (let i = 1; i <= 2_120; i += 1) {
            const id = BotMemoryId.make(`bulk-scale-${i}`);
            const tsDateTime = DateTime.add(oldestDateTime, { seconds: i });
            const tsMs = DateTime.toEpochMillis(tsDateTime);
            const tsIso = IsoDateTime.make(DateTime.formatIso(tsDateTime));
            yield* store.insert({
              id,
              scopeKind: "global",
              scopeKey: "global",
              kind: "fact",
              summary: `常规海量填充记忆记录编号 ${i}`,
              detail: "",
              pinned: false,
              status: "active",
              supersededBy: null,
              trust: "bot_observed",
              confidence: 0.7,
              sourceThreadId: null,
              sourceRunId: null,
              sourceEnvironmentId: ENV_ID,
              propagationPolicy: "local-only",
              hlcPhysicalMs: tsMs,
              hlcLogical: 0,
              hlcEnvironmentId: ENV_ID,
              nowIso: tsIso,
            });
            yield* store.updateEmbedding({
              id,
              model: modelId,
              dim: qBg.dim,
              bytes: qBg.bytes,
              scale: qBg.scale,
              nowIso: tsIso,
            });
          }

          const scannedVectors = yield* store.listActiveEmbeddingVectorsInScopes({
            scopes: [{ scopeKind: "global", scopeKey: "global" }],
            activeModelId: modelId,
          });
          assert.isAbove(scannedVectors.length, 2_120);

          const prescreened = prescreenEmbeddings({
            entries: scannedVectors,
            queryEmbedding: quantizeEmbeddingInt8(needleQueryVec),
            activeModelId: modelId,
            topK: 60,
          });
          assert.isNotNull(prescreened);
          assert.strictEqual(prescreened!.topEntries[0]?.id, oldestId);
          assert.strictEqual(prescreened!.distribution.sampleCount, scannedVectors.length);

          const needleSearch = yield* memory.search({
            query: "oldest needle beyond 2000",
            includeEnv: false,
            gateMode: "router",
            limit: 5,
          });
          assert.strictEqual(needleSearch.items[0]?.id, oldestId);

          // Assert 4: Large-corpus logarithmic anisotropic gate tightening rejects marginal tail noise
          // (cos=0.825 on median=0.78, std=0.02 -> gateZ=2.25, rg=0.205) that would pass a small corpus,
          // while keeping strong semantic outliers (cos=0.86 -> gateZ=4.0, rg=0.364).
          const borderItem = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("aniso-border"),
            summary: "Marginal anisotropic tail candidate",
          };
          const strongItem = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("aniso-strong"),
            summary: "Strong anisotropic semantic hit",
          };
          const smallCorpusRes = fuseHybridMemories({
            candidates: [
              {
                item: borderItem,
                sparseScore: 0,
                embedding: null,
                precomputedCosine: 0.825,
              },
            ],
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 40,
              mean: 0.78,
              median: 0.78,
              std: 0.02,
              topCosine: 0.825,
            },
          });
          assert.strictEqual(smallCorpusRes.length, 1);

          const largeCorpusRes = fuseHybridMemories({
            candidates: [
              {
                item: borderItem,
                sparseScore: 0,
                embedding: null,
                precomputedCosine: 0.825,
              },
              {
                item: strongItem,
                sparseScore: 0,
                embedding: null,
                precomputedCosine: 0.86,
              },
            ],
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 1_000,
              mean: 0.78,
              median: 0.78,
              std: 0.02,
              topCosine: 0.86,
            },
          });
          assert.deepStrictEqual(
            largeCorpusRes.map((entry) => entry.item.id),
            [strongItem.id],
          );

          // Assert 5 (Finding 1 & 2): Zero-overlap cross-lingual numeric conflict still flags entityConflict
          // and blocks vector resurrection, whereas generic-hypernym zero-DF overlap only penalizes sparse score.
          const crossLangNumericItem = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("cross-lang-20-gallon"),
            summary: "家里鱼缸容量是 20 加仑，养了热带鱼",
          };
          const crossLangQueryTerms = tokenizeMemoryQuery(
            "How many fish are in my 30-gallon tank?",
          );
          const crossLangScored = scoreMemoryItemDetailed({
            item: crossLangNumericItem,
            terms: crossLangQueryTerms,
            nowMs: DateTime.toEpochMillis(now),
          });
          assert.strictEqual(crossLangScored.score, 0);
          assert.isTrue(crossLangScored.entityConflict);
          const blockedCrossLang = fuseHybridMemories({
            candidates: [
              {
                item: crossLangNumericItem,
                sparseScore: crossLangScored.score,
                entityConflict: crossLangScored.entityConflict,
                embedding: null,
                precomputedCosine: 0.99,
              },
            ],
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 40,
              mean: 0.78,
              median: 0.78,
              std: 0.02,
              topCosine: 0.99,
            },
          });
          assert.strictEqual(blockedCrossLang.length, 0);

          const supperPrefItem = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("generic-overlap-supper"),
            summary: "I prefer low-carb keto salmon food in the evenings",
          };
          const supperPool = [
            supperPrefItem,
            ...Array.from({ length: 6 }, (_, idx) => ({
              ...isoCandidates[0]!.item,
              id: BotMemoryId.make(`supper-bg-${idx}`),
              summary: `Unrelated engineering note ${idx} about caching`,
            })),
          ];
          const supperTerms = tokenizeMemoryQuery("What food do I prefer for supper?");
          const supperStats = buildCorpusTermStats(supperPool, supperTerms);
          const supperScored = scoreMemoryItemDetailed({
            item: supperPrefItem,
            terms: supperTerms,
            corpusStats: supperStats,
            nowMs: DateTime.toEpochMillis(now),
          });
          assert.isFalse(supperScored.entityConflict);
          const recalledSupper = fuseHybridMemories({
            candidates: [
              {
                item: supperPrefItem,
                sparseScore: supperScored.score,
                entityConflict: supperScored.entityConflict,
                embedding: null,
                precomputedCosine: 0.92,
              },
            ],
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 40,
              mean: 0.78,
              median: 0.78,
              std: 0.02,
              topCosine: 0.92,
            },
          });
          assert.strictEqual(recalledSupper[0]?.item.id, supperPrefItem.id);

          const nearbyScopes = [
            ["tag", 1.186, 0.866],
            ["env", 1.341, 0.865],
            ["global", 1.032, 0.861],
            ["repo", 1.29, 0.852],
          ] as const;
          const nearby = fuseHybridMemories({
            candidates: nearbyScopes.map(([scopeKind, sparseScore, precomputedCosine]) => ({
              item: { ...isoCandidates[0]!.item, scopeKind, id: BotMemoryId.make(scopeKind) },
              sparseScore,
              precomputedCosine,
              embedding: null,
            })),
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 28,
              mean: 0.8,
              median: 0.8,
              std: 0.022,
              topCosine: 0.866,
            },
          });
          assert.deepStrictEqual(
            nearby.map(({ item }) => item.scopeKind),
            ["env", "repo", "tag", "global"],
          );

          // Assert 6 (Finding 3 & 4): Transitive cosine tie-breaking is order-independent, and
          // rejected anisotropic noise cannot flip a stronger env lexical hit.
          const tieA = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("tie-a"),
            summary: "Alpha",
          };
          const tieB = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("tie-b"),
            summary: "Beta",
          };
          const tieC = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("tie-c"),
            summary: "Gamma",
          };
          const tieDist = {
            sampleCount: 40,
            mean: 0.72,
            median: 0.72,
            std: 0.02,
            topCosine: 0.8000016,
          };
          const candA = { item: tieA, sparseScore: 0.5, embedding: null, precomputedCosine: 0.8 };
          const candB = {
            item: tieB,
            sparseScore: 0.49,
            embedding: null,
            precomputedCosine: 0.8000008,
          };
          const candC = {
            item: tieC,
            sparseScore: 0.48,
            embedding: null,
            precomputedCosine: 0.8000016,
          };
          const runTiePerm = (cands: ReadonlyArray<typeof candA>) =>
            fuseHybridMemories({
              candidates: cands,
              queryEmbedding: qNeedle,
              activeModelId: modelId,
              gateMode: "router",
              minSparseScore: 0.22,
              limit: 5,
              corpusDistribution: tieDist,
            }).map((entry) => ({ id: entry.item.id, score: entry.score }));
          const permABC = runTiePerm([candA, candB, candC]);
          const permACB = runTiePerm([candA, candC, candB]);
          const permBAC = runTiePerm([candB, candA, candC]);
          assert.deepStrictEqual(permABC, permACB);
          assert.deepStrictEqual(permABC, permBAC);
          assert.deepStrictEqual(
            permABC.map((entry) => entry.id),
            [tieC.id, tieB.id, tieA.id],
          );

          const strongEnvItem = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("strong-env-lexical"),
            scopeKind: "env" as const,
            scopeKey: String(ENV_ID),
            summary: "Environment deployment rule",
          };
          const noisyGlobalItem = {
            ...isoCandidates[0]!.item,
            id: BotMemoryId.make("noisy-global-lexical"),
            scopeKind: "global" as const,
            scopeKey: "global",
            summary: "Global weak mention",
          };
          const noiseProtected = fuseHybridMemories({
            candidates: [
              { item: strongEnvItem, sparseScore: 1.15, embedding: null, precomputedCosine: 0.784 },
              {
                item: noisyGlobalItem,
                sparseScore: 0.75,
                embedding: null,
                precomputedCosine: 0.805,
              },
            ],
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 40,
              mean: 0.785,
              median: 0.785,
              std: 0.006,
              topCosine: 0.805,
            },
          });
          assert.strictEqual(noiseProtected[0]?.item.id, strongEnvItem.id);

          // Tight-spread cluster just below median=0.55 also respects the effective-std floor.
          const subThresholdProtected = fuseHybridMemories({
            candidates: [
              { item: strongEnvItem, sparseScore: 1.15, embedding: null, precomputedCosine: 0.539 },
              {
                item: noisyGlobalItem,
                sparseScore: 0.85,
                embedding: null,
                precomputedCosine: 0.56,
              },
            ],
            queryEmbedding: isoQuery,
            activeModelId: "openai_compatible:test",
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 40,
              mean: 0.54,
              median: 0.54,
              std: 0.006,
              topCosine: 0.56,
            },
          });
          assert.strictEqual(subThresholdProtected[0]?.item.id, strongEnvItem.id);

          // Small-sample (<4) rejected vector candidates get 0 boost in both router and auto modes.
          const smallSampleNoBoost = fuseHybridMemories({
            candidates: [
              { item: strongEnvItem, sparseScore: 1.05, embedding: null, precomputedCosine: null },
              {
                item: noisyGlobalItem,
                sparseScore: 0.78,
                embedding: null,
                precomputedCosine: 0.79,
              },
            ],
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 3,
              mean: 0.78,
              median: 0.78,
              std: 0.01,
              topCosine: 0.79,
            },
          });
          assert.strictEqual(smallSampleNoBoost[0]?.item.id, strongEnvItem.id);
          assert.strictEqual(smallSampleNoBoost[1]?.score, 0.78);
          const smallSampleAutoNoBoost = fuseHybridMemories({
            candidates: [
              { item: strongEnvItem, sparseScore: 1.05, embedding: null, precomputedCosine: null },
              {
                item: noisyGlobalItem,
                sparseScore: 0.78,
                embedding: null,
                precomputedCosine: 0.95,
              },
            ],
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "auto",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 3,
              mean: 0.78,
              median: 0.78,
              std: 0.01,
              topCosine: 0.95,
            },
          });
          assert.strictEqual(smallSampleAutoNoBoost[0]?.item.id, strongEnvItem.id);
          assert.strictEqual(smallSampleAutoNoBoost[1]?.score, 0.78);

          // Assert 7 (Finding 5 & 7): listActiveEmbeddingVectorsInScopes orders newest-first with
          // exact scope-pair filtering; small-sample (<4) gating & buildCorpusTermStats fast-path hold.
          const newestGlobalId = BotMemoryId.make("newest-global-row");
          const newestGlobalDateTime = DateTime.add(now, { seconds: 10 });
          const newestGlobalIso = IsoDateTime.make(DateTime.formatIso(newestGlobalDateTime));
          yield* store.insert({
            id: newestGlobalId,
            scopeKind: "global",
            scopeKey: "global",
            kind: "fact",
            summary: "最新创建的全局向量记忆记录",
            detail: "",
            pinned: false,
            status: "active",
            supersededBy: null,
            trust: "user_explicit",
            confidence: 0.9,
            sourceThreadId: null,
            sourceRunId: null,
            sourceEnvironmentId: ENV_ID,
            propagationPolicy: "local-only",
            hlcPhysicalMs: DateTime.toEpochMillis(newestGlobalDateTime),
            hlcLogical: 0,
            hlcEnvironmentId: ENV_ID,
            nowIso: newestGlobalIso,
          });
          yield* store.updateEmbedding({
            id: newestGlobalId,
            model: modelId,
            dim: qBg.dim,
            bytes: qBg.bytes,
            scale: qBg.scale,
            nowIso: newestGlobalIso,
          });
          const newestLimited = yield* store.listActiveEmbeddingVectorsInScopes({
            scopes: [{ scopeKind: "global", scopeKey: "global" }],
            activeModelId: modelId,
            limit: 1,
          });
          assert.strictEqual(newestLimited.length, 1);
          assert.strictEqual(newestLimited[0]?.id, newestGlobalId);

          // Exact (scope_kind, scope_key) pair filtering must exclude cross-product distractors.
          const pairRepoA = BotMemoryId.make("pair-repo-a");
          const pairTagB = BotMemoryId.make("pair-tag-b");
          const pairCrossDistractor = BotMemoryId.make("pair-repo-b-cross");
          for (const [id, scopeKind, scopeKey] of [
            [pairRepoA, "repo", "pair-key-a"],
            [pairTagB, "tag", "pair-key-b"],
            [pairCrossDistractor, "repo", "pair-key-b"],
          ] as const) {
            yield* store.insert({
              id,
              scopeKind,
              scopeKey,
              kind: "fact",
              summary: `Scope pair item ${id}`,
              detail: "",
              pinned: false,
              status: "active",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceThreadId: null,
              sourceRunId: null,
              sourceEnvironmentId: ENV_ID,
              propagationPolicy: "local-only",
              hlcPhysicalMs: DateTime.toEpochMillis(newestGlobalDateTime),
              hlcLogical: 0,
              hlcEnvironmentId: ENV_ID,
              nowIso: newestGlobalIso,
            });
            yield* store.updateEmbedding({
              id,
              model: modelId,
              dim: qBg.dim,
              bytes: qBg.bytes,
              scale: qBg.scale,
              nowIso: newestGlobalIso,
            });
          }
          const exactPairRows = yield* store.listActiveEmbeddingVectorsInScopes({
            scopes: [
              { scopeKind: "repo", scopeKey: "pair-key-a" },
              { scopeKind: "tag", scopeKey: "pair-key-b" },
            ],
            activeModelId: modelId,
          });
          const exactPairIds = new Set(exactPairRows.map((row) => row.id));
          assert.isTrue(exactPairIds.has(pairRepoA));
          assert.isTrue(exactPairIds.has(pairTagB));
          assert.isFalse(exactPairIds.has(pairCrossDistractor));

          const smallItem1 = { ...isoCandidates[0]!.item, id: BotMemoryId.make("small-1") };
          const smallItem2 = { ...isoCandidates[0]!.item, id: BotMemoryId.make("small-2") };
          const smallSinglePass = fuseHybridMemories({
            candidates: [
              { item: smallItem1, sparseScore: 0, embedding: null, precomputedCosine: 0.4 },
            ],
            queryEmbedding: isoQuery,
            activeModelId: "openai_compatible:test",
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: { sampleCount: 1, mean: 0.4, median: 0.4, std: 0, topCosine: 0.4 },
          });
          assert.strictEqual(smallSinglePass.length, 1);
          const smallAutoReject = fuseHybridMemories({
            candidates: [
              { item: smallItem1, sparseScore: 0, embedding: null, precomputedCosine: 0.95 },
            ],
            queryEmbedding: isoQuery,
            activeModelId: "openai_compatible:test",
            gateMode: "auto",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 3,
              mean: 0.6,
              median: 0.6,
              std: 0.2,
              topCosine: 0.95,
            },
          });
          assert.strictEqual(smallAutoReject.length, 0);
          const smallAnisoNoiseReject = fuseHybridMemories({
            candidates: [
              { item: smallItem1, sparseScore: 0, embedding: null, precomputedCosine: 0.79 },
              { item: smallItem2, sparseScore: 0, embedding: null, precomputedCosine: 0.77 },
            ],
            queryEmbedding: qNeedle,
            activeModelId: modelId,
            gateMode: "router",
            minSparseScore: 0.22,
            limit: 5,
            corpusDistribution: {
              sampleCount: 2,
              mean: 0.78,
              median: 0.78,
              std: 0.01,
              topCosine: 0.79,
            },
          });
          assert.strictEqual(smallAnisoNoiseReject.length, 0);

          const eqCorpus = [
            {
              summary: "Migrated auth/session_token handler in payments-api",
              detail: "并发部署必须开启灰度发布",
            },
            {
              summary: "Retrying failed webhooks with exponential backoff",
              detail: "单测检查重试策略",
            },
            { summary: "Database connection pooling for Postgres 16", detail: "连接池配置优化" },
            { summary: "Android ProGuard R8 keep rules", detail: "混淆保留 JNI 回调" },
            { summary: "Desktop Electron SQLite rebuild guide", detail: "原生模块编译" },
            {
              summary: "Prefer Chinese PR descriptions and concise bullet points",
              detail: "提交规范与审查模板",
            },
          ];
          const eqTerms = tokenizeMemoryQuery("auth/session_token retrying 灰度发布 PR 并发");
          const fastStats = buildCorpusTermStats(eqCorpus, eqTerms);
          const fullStats = buildCorpusTermStats(eqCorpus);
          assert.strictEqual(fastStats.docCount, fullStats.docCount);
          const queriedTerms = new Set<string>([
            ...eqTerms.asciiTokens,
            ...eqTerms.asciiStems.values(),
            ...eqTerms.cjkBigrams,
            ...eqTerms.expandedConcepts.flatMap((c) => [
              ...c.matchedAsciiTokens,
              ...c.matchedCjkBigrams,
            ]),
          ]);
          for (const term of queriedTerms) {
            assert.strictEqual(
              fastStats.docFreq.get(term) ?? 0,
              fullStats.docFreq.get(term) ?? 0,
              `DF mismatch for term "${term}"`,
            );
          }
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("invalidates embeddings on edit and re-indexes on model switch", () =>
    Effect.gen(function* () {
      const seenPassages: Array<{
        readonly modelId: string;
        readonly texts: ReadonlyArray<string>;
      }> = [];
      let failBackgroundEmbed = false;
      let embedAttempted = yield* Deferred.make<void>();

      const loader: BotMemoryEmbeddingService.LocalOnnxEmbeddingLoader["Service"] = {
        embed: (input) =>
          Effect.gen(function* () {
            seenPassages.push({ modelId: input.modelId, texts: input.texts });
            if (failBackgroundEmbed) {
              yield* Deferred.succeed(embedAttempted, undefined);
              return yield* new BotMemoryError({ reason: "io_failed" });
            }
            return input.texts.map((_, idx) => makeSeededVector(idx + 1, 384));
          }),
      };

      const testLayer = makeTestLayers({
        settings: {
          botMemoryEmbedding: {
            ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
            mode: "local_onnx",
            localModelId: "Xenova/multilingual-e5-small",
          },
        },
        localOnnxLoader: loader,
      });

      yield* Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;
        const store = yield* BotMemoryStore.BotMemoryStore;
        const serverSettings = yield* ServerSettings.ServerSettingsService;

        const m1 = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "第一条测试记忆用于验证编辑失效",
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "第二条测试记忆用于计数校验",
        });
        yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "第三条测试记忆用于模型切换回填",
        });

        const initial = yield* memory.mutate({ action: "reindex", force: false });
        assert.strictEqual(initial.embeddingStatus?.indexedCount, 3);
        assert.strictEqual(initial.embeddingStatus?.pendingCount, 0);

        failBackgroundEmbed = true;
        embedAttempted = yield* Deferred.make<void>();
        yield* memory.mutate({
          action: "update",
          id: m1.item!.id,
          summary: "第一条测试记忆的更新后摘要",
        });
        yield* Deferred.await(embedAttempted);
        assert.strictEqual(
          yield* store.countIndexedForModel("local_onnx:Xenova/multilingual-e5-small"),
          2,
        );

        failBackgroundEmbed = false;
        const backfilled = yield* memory.backfillEmbeddings({ allowInstall: false });
        assert.strictEqual(backfilled.state, "ready");
        assert.strictEqual(backfilled.indexedCount, 3);
        assert.strictEqual(backfilled.pendingCount, 0);

        yield* serverSettings.updateSettings({
          botMemoryEmbedding: {
            ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
            mode: "local_onnx",
            localModelId: "Xenova/bge-small-zh-v1.5",
          },
        });
        const afterSwitch = yield* memory.getEmbeddingStatus();
        assert.strictEqual(afterSwitch.modelId, "local_onnx:Xenova/bge-small-zh-v1.5");
        assert.strictEqual(afterSwitch.indexedCount, 0);
        assert.strictEqual(afterSwitch.pendingCount, 3);

        seenPassages.length = 0;
        const reindexedNew = yield* memory.mutate({ action: "reindex", force: false });
        assert.strictEqual(reindexedNew.embeddingStatus?.state, "ready");
        assert.strictEqual(reindexedNew.embeddingStatus?.indexedCount, 3);
        assert.strictEqual(reindexedNew.embeddingStatus?.pendingCount, 0);
        assert.isTrue(
          seenPassages
            .filter((call) => call.modelId === "Xenova/bge-small-zh-v1.5")
            .every((call) => call.texts.every((text) => !text.startsWith("passage: "))),
        );
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect(
    "supports openai_compatible backend with optional Ollama key, out-of-order indices, and graceful degradation",
    () =>
      Effect.gen(function* () {
        const requests: Array<{
          readonly method: string;
          readonly url: string;
          readonly auth: string | undefined;
          readonly body: { readonly model?: string; readonly input?: ReadonlyArray<string> };
        }> = [];
        let responseMode: "ok" | "error_500" | "timeout" = "ok";

        const vecAlpha = makeBlockUnitVector([[0, 1]]);
        const vecBeta = makeBlockUnitVector([[1, 1]]);

        const httpClient: HttpClient.HttpClient = HttpClient.makeWith(
          (
            effect: Effect.Effect<
              HttpClientRequest.HttpClientRequest,
              HttpClientError.HttpClientError
            >,
          ) =>
            Effect.flatMap(effect, (request) => {
              const rawBody =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "{}";
              const parsed = JSON.parse(rawBody) as {
                readonly model?: string;
                readonly input?: ReadonlyArray<string>;
              };
              requests.push({
                method: request.method,
                url: request.url,
                auth: request.headers.authorization,
                body: parsed,
              });

              if (responseMode === "error_500") {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("upstream failure", { status: 500 }),
                  ),
                );
              }
              if (responseMode === "timeout") {
                return Effect.sleep("20 seconds").pipe(
                  Effect.map(() =>
                    HttpClientResponse.fromWeb(request, Response.json({ data: [] })),
                  ),
                );
              }

              const inputs = parsed.input ?? [];
              const data = inputs
                .map((text, index) => ({
                  index,
                  embedding: Array.from(
                    text.includes("alpha") || text.includes("first topic") ? vecAlpha : vecBeta,
                  ),
                }))
                .toReversed();
              return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ data })));
            }),
          Effect.succeed,
        );

        const testLayer = makeTestLayers({
          settings: {
            botMemoryEmbedding: {
              ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
              mode: "openai_compatible",
              apiBaseUrl: "http://127.0.0.1:11434/v1/",
              apiModel: "nomic-embed-text",
              apiKey: "",
            },
          },
          httpClient,
        });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const embedService = yield* BotMemoryEmbeddingService.BotMemoryEmbeddingService;
          const serverSettings = yield* ServerSettings.ServerSettingsService;

          const alphaItem = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "alpha service uses strict retries",
          });
          const betaItem = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "beta worker batches events",
          });

          requests.length = 0;
          const reindexed = yield* memory.mutate({ action: "reindex", force: true });
          assert.strictEqual(reindexed.embeddingStatus?.state, "ready");
          assert.strictEqual(reindexed.embeddingStatus?.indexedCount, 2);
          assert.isAtLeast(requests.length, 1);
          const indexReq = requests[0]!;
          assert.strictEqual(indexReq.method, "POST");
          assert.strictEqual(indexReq.url, "http://127.0.0.1:11434/v1/embeddings");
          assert.isUndefined(indexReq.auth);
          assert.strictEqual(indexReq.body.model, "nomic-embed-text");
          assert.strictEqual(indexReq.body.input?.length, 2);

          // Out-of-order response indices must map back to the right memories (zero lexical overlap).
          const alphaHit = yield* memory.search({
            query: "first topic",
            gateMode: "router",
          });
          assert.strictEqual(alphaHit.items[0]?.id, alphaItem.item!.id);
          assert.isFalse(alphaHit.items.some((item) => item.id === betaItem.item!.id));

          const betaHit = yield* memory.search({
            query: "second topic",
            gateMode: "router",
          });
          assert.strictEqual(betaHit.items[0]?.id, betaItem.item!.id);
          assert.isFalse(betaHit.items.some((item) => item.id === alphaItem.item!.id));

          // Non-empty API key sends Authorization: Bearer header.
          yield* serverSettings.updateSettings({
            botMemoryEmbedding: {
              ...DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
              mode: "openai_compatible",
              apiBaseUrl: "http://127.0.0.1:11434/v1",
              apiModel: "nomic-embed-text",
              apiKey: "sk-ollama-secret",
            },
          });
          requests.length = 0;
          const authQuery = yield* embedService.embedQuery("alpha");
          assert.isNotNull(authQuery);
          assert.strictEqual(requests[0]?.auth, "Bearer sk-ollama-secret");

          // HTTP 500 degrades gracefully to sparse fallback.
          responseMode = "error_500";
          const failed500 = yield* embedService.embedQuery("alpha");
          assert.isNull(failed500);
          assert.strictEqual((yield* embedService.getRuntimeSnapshot()).state, "error");
          const sparseFallback500 = yield* memory.search({ query: "alpha retries" });
          assert.isTrue(sparseFallback500.items.some((item) => item.id === alphaItem.item!.id));

          // Request timeout degrades gracefully via TestClock without blocking sparse search.
          responseMode = "timeout";
          const timedOutFiber = yield* embedService.embedQuery("alpha").pipe(Effect.forkChild);
          yield* TestClock.adjust("16 seconds");
          const failedTimeout = yield* Fiber.join(timedOutFiber);
          assert.isNull(failedTimeout);
          const timeoutSnap = yield* embedService.getRuntimeSnapshot();
          assert.strictEqual(timeoutSnap.state, "error");
          assert.include(timeoutSnap.lastError ?? "", "timed out");

          const fallbackSearchFiber = yield* memory
            .search({ query: "alpha retries" })
            .pipe(Effect.forkChild);
          yield* TestClock.adjust("16 seconds");
          const sparseFallbackTimeout = yield* Fiber.join(fallbackSearchFiber);
          assert.isTrue(sparseFallbackTimeout.items.some((item) => item.id === alphaItem.item!.id));
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("reconciles replaceFromMarkdown edits losslessly back to SQLite across scopes", () =>
    Effect.gen(function* () {
      const memory = yield* BotMemoryService.BotMemoryService;

      const kept = yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        kind: "preference",
        summary: "Prefer concise bullet summaries",
        pinned: true,
      });
      const removed = yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        kind: "fact",
        summary: "Temporary note to delete in markdown",
      });
      const repoItem = yield* memory.mutate({
        action: "create",
        scopeKind: "repo",
        scopeKey: "git:github.com/org/t3code",
        kind: "lesson",
        summary: "Run vp run check:changed before push",
      });

      const exported = yield* memory.exportMarkdown();
      assert.include(exported, "Prefer concise bullet summaries");
      assert.include(exported, "Temporary note to delete in markdown");
      assert.include(exported, "(git:github.com/org/t3code) Run vp run check:changed");

      const edited = [
        "# Bot Memory",
        "",
        "## Global",
        "",
        "- [pinned] [preference] Prefer concise bullet summaries",
        "  Updated detail line from markdown",
        "- [fact] Added directly in MEMORY.md editor",
        "",
        "## Repositories",
        "",
        "- [lesson] (git:github.com/org/t3code) Run vp run check:changed before push",
      ].join("\n");

      const afterMarkdown = yield* memory.replaceFromMarkdown(edited);
      assert.include(afterMarkdown, "Updated detail line from markdown");
      assert.include(afterMarkdown, "Added directly in MEMORY.md editor");
      assert.notInclude(afterMarkdown, "Temporary note to delete in markdown");

      // Untouched items keep their original IDs while deleted lines become tombstones.
      const keptAfter = yield* memory.get(kept.item!.id);
      assert.strictEqual(keptAfter?.detail, "Updated detail line from markdown");
      assert.strictEqual(keptAfter?.pinned, true);
      const repoAfter = yield* memory.get(repoItem.item!.id);
      assert.strictEqual(repoAfter?.status, "active");
      const removedAfter = yield* memory.get(removed.item!.id);
      assert.strictEqual(removedAfter?.status, "deleted");

      const activeList = yield* memory.list({ status: "active" });
      assert.strictEqual(activeList.totalActive, 3);
      assert.isTrue(
        activeList.items.some((item) => item.summary === "Added directly in MEMORY.md editor"),
      );

      // Multiline detail starting with `- ` and `## `, 1-char summary, and `)` in scopeKey round-trip losslessly.
      const edge = yield* memory.mutate({
        action: "create",
        scopeKind: "repo",
        scopeKey: "folder:/Users/dev/app (v2)",
        kind: "fact",
        summary: "茶",
        detail: "- bullet detail\n## heading detail",
      });
      const edgeExported = yield* memory.exportMarkdown();
      const afterEdgeRoundTrip = yield* memory.replaceFromMarkdown(edgeExported);
      const edgeAfter = yield* memory.get(edge.item!.id);
      assert.strictEqual(edgeAfter?.status, "active");
      assert.strictEqual(edgeAfter?.summary, "茶");
      assert.strictEqual(edgeAfter?.scopeKey, "folder:/Users/dev/app (v2)");
      assert.strictEqual(edgeAfter?.detail, "- bullet detail\n## heading detail");
      assert.include(afterEdgeRoundTrip, "  > - bullet detail");
      assert.include(afterEdgeRoundTrip, "  > ## heading detail");

      // Missing `(scopeKey)` under `## Repositories` must be rejected rather than silently widened to global.
      const invalidErr = yield* memory
        .replaceFromMarkdown("# Bot Memory\n\n## Repositories\n\n- [lesson] missing scope key")
        .pipe(Effect.flip);
      assert.strictEqual(invalidErr.reason, "invalid");

      // Non-canonical headings containing legacy substrings (e.g. `## Local Environment Preferences`)
      // must be rejected in strict mode rather than widening local notes to global.
      const unknownHeadingErr = yield* memory
        .replaceFromMarkdown(
          "# Bot Memory\n\n## Local Environment Preferences\n\n- [preference] Stay on this host",
        )
        .pipe(Effect.flip);
      assert.strictEqual(unknownHeadingErr.reason, "invalid");
    }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "enforces opt-in bilateral cross-machine sync with HLC LWW, tombstones, and secret redaction",
    () =>
      Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;
        const serverSettings = yield* ServerSettings.ServerSettingsService;

        // Disabled by default: both export and inbound apply fail with disabled.
        const exportDisabled = yield* memory.exportSyncSnapshot().pipe(Effect.flip);
        assert.strictEqual(exportDisabled.reason, "disabled");
        const applyDisabled = yield* memory.applyRemoteSync({ records: [] }).pipe(Effect.flip);
        assert.strictEqual(applyDisabled.reason, "disabled");

        // Seed local items before turning sync on.
        const portable = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "preference",
          summary: "Always write PR descriptions in Chinese",
        });
        const localEnvOnly = yield* memory.mutate({
          action: "create",
          scopeKind: "env",
          kind: "fact",
          summary: "Local proxy listens on port 7890",
        });
        const folderOnly = yield* memory.mutate({
          action: "create",
          scopeKind: "repo",
          scopeKey: "folder:/Users/dev/scratch",
          kind: "lesson",
          summary: "Folder-scoped note stays local",
        });
        const episodeOnly = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "episode",
          summary: "Working on branch xyz today",
        });

        yield* serverSettings.updateSettings({ botMemorySyncEnabled: true });
        const promoted = yield* memory.promotePortableMemoriesForSync();
        assert.strictEqual(promoted, 1);

        const snapshot = yield* memory.exportSyncSnapshot();
        const ids = snapshot.records.map((r) => r.id);
        assert.include(ids, portable.item!.id);
        assert.notInclude(ids, localEnvOnly.item!.id);
        assert.notInclude(ids, folderOnly.item!.id);
        assert.notInclude(ids, episodeOnly.item!.id);

        const peerEnvId = EnvironmentId.make("env-peer-remote");
        const nowIso = IsoDateTime.make("2026-12-27T12:00:00.000Z");
        const newerMs = snapshot.records[0]!.hlcPhysicalMs + 60_000;
        const remoteNewId = BotMemoryId.make("mem-remote-new-1");
        const remoteEnvLeakId = BotMemoryId.make("mem-remote-env-leak");

        const applied = yield* memory.applyRemoteSync(
          {
            records: [
              // Newer LWW update for existing portable record + secret redaction check.
              {
                ...snapshot.records[0]!,
                summary: "Updated remote rule with token ghp_123456789012345678901234567890123456",
                hlcPhysicalMs: newerMs,
                hlcLogical: 1,
                hlcEnvironmentId: peerEnvId,
                updatedAt: nowIso,
              },
              // Brand new portable record from peer.
              {
                id: remoteNewId,
                scopeKind: "repo",
                scopeKey: "git:github.com/org/t3code",
                kind: "lesson",
                summary: "Synced repo pitfall from peer Mac",
                detail: "",
                pinned: false,
                status: "active",
                supersededBy: null,
                trust: "user_explicit",
                confidence: 0.9,
                sourceEnvironmentId: peerEnvId,
                propagationPolicy: "trusted-all",
                hlcPhysicalMs: newerMs,
                hlcLogical: 0,
                hlcEnvironmentId: peerEnvId,
                createdAt: nowIso,
                updatedAt: nowIso,
                deletedAt: null,
              },
              // Non-portable env record must be ignored even if peer sent it.
              {
                id: remoteEnvLeakId,
                scopeKind: "env",
                scopeKey: String(peerEnvId),
                kind: "fact",
                summary: "Remote local-only secret path",
                detail: "",
                pinned: false,
                status: "active",
                supersededBy: null,
                trust: "user_explicit",
                confidence: 0.9,
                sourceEnvironmentId: peerEnvId,
                propagationPolicy: "trusted-all",
                hlcPhysicalMs: newerMs,
                hlcLogical: 0,
                hlcEnvironmentId: peerEnvId,
                createdAt: nowIso,
                updatedAt: nowIso,
                deletedAt: null,
              },
            ],
          },
          peerEnvId,
        );
        assert.strictEqual(applied.appliedCount, 2);

        const updatedPortable = yield* memory.get(portable.item!.id);
        assert.include(updatedPortable?.summary ?? "", "[REDACTED_GH_TOKEN]");
        assert.notInclude(updatedPortable?.summary ?? "", "ghp_1234567890");
        const syncedRepo = yield* memory.get(remoteNewId);
        assert.strictEqual(syncedRepo?.summary, "Synced repo pitfall from peer Mac");
        assert.isNull(yield* memory.get(remoteEnvLeakId));

        // Older HLC record must be ignored (no rollback).
        const staleApply = yield* memory.applyRemoteSync({
          records: [
            {
              ...snapshot.records[0]!,
              summary: "Stale older overwrite attempt",
              hlcPhysicalMs: 0,
              hlcLogical: 0,
              hlcEnvironmentId: peerEnvId,
              updatedAt: nowIso,
            },
          ],
        });
        assert.strictEqual(staleApply.appliedCount, 0);
        assert.notInclude((yield* memory.get(portable.item!.id))?.summary ?? "", "Stale older");

        // Tombstone with newer HLC propagates deletion cleanly.
        const tombstoneApply = yield* memory.applyRemoteSync({
          records: [
            {
              id: remoteNewId,
              scopeKind: "repo",
              scopeKey: "git:github.com/org/t3code",
              kind: "lesson",
              summary: "Synced repo pitfall from peer Mac",
              detail: "",
              pinned: false,
              status: "deleted",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceEnvironmentId: peerEnvId,
              propagationPolicy: "trusted-all",
              hlcPhysicalMs: newerMs + 5_000,
              hlcLogical: 0,
              hlcEnvironmentId: peerEnvId,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: nowIso,
            },
          ],
        });
        assert.strictEqual(tombstoneApply.appliedCount, 1);
        assert.strictEqual((yield* memory.get(remoteNewId))?.status, "deleted");

        // Clock-skew protection: deleting a record whose HLC is 5 minutes in the future must still
        // advance monotonically so the remote peer's older active record cannot resurrect it.
        const futureMs = newerMs + 300_000;
        const skewedId = BotMemoryId.make("mem-skewed-future-1");
        yield* memory.applyRemoteSync({
          records: [
            {
              id: skewedId,
              scopeKind: "global",
              scopeKey: "global",
              kind: "fact",
              summary: "Created by a clock-skewed peer ahead of local wall clock",
              detail: "",
              pinned: false,
              status: "active",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceEnvironmentId: peerEnvId,
              propagationPolicy: "trusted-all",
              hlcPhysicalMs: futureMs,
              hlcLogical: 2,
              hlcEnvironmentId: peerEnvId,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
        });
        yield* memory.mutate({ action: "delete", id: skewedId });
        const resurrAttempt = yield* memory.applyRemoteSync({
          records: [
            {
              id: skewedId,
              scopeKind: "global",
              scopeKey: "global",
              kind: "fact",
              summary: "Created by a clock-skewed peer ahead of local wall clock",
              detail: "",
              pinned: false,
              status: "active",
              supersededBy: null,
              trust: "user_explicit",
              confidence: 0.9,
              sourceEnvironmentId: peerEnvId,
              propagationPolicy: "trusted-all",
              hlcPhysicalMs: futureMs,
              hlcLogical: 2,
              hlcEnvironmentId: peerEnvId,
              createdAt: nowIso,
              updatedAt: nowIso,
              deletedAt: null,
            },
          ],
        });
        assert.strictEqual(resurrAttempt.appliedCount, 0);
        assert.strictEqual((yield* memory.get(skewedId))?.status, "deleted");

        // Moving a shared memory into a private `env` scope emits a redacted shared tombstone
        // and keeps private content separate without disclosing it over sync.
        const movedPrivate = yield* memory.mutate({
          action: "update",
          id: portable.item!.id,
          scopeKind: "env",
          scopeKey: "local",
        });
        assert.isNotNull(movedPrivate.item);
        assert.notStrictEqual(movedPrivate.item!.id, portable.item!.id);
        assert.strictEqual(movedPrivate.item!.scopeKind, "env");
        assert.strictEqual(movedPrivate.item!.propagationPolicy, "local-only");
        const withdrawnRow = yield* memory.get(portable.item!.id);
        assert.strictEqual(withdrawnRow?.status, "deleted");
        assert.strictEqual(withdrawnRow?.summary, "[deleted]");
        assert.strictEqual(withdrawnRow?.detail, "");
        const afterWithdrawSnapshot = yield* memory.exportSyncSnapshot();
        const exportedTombstone = afterWithdrawSnapshot.records.find(
          (rec) => rec.id === portable.item!.id,
        );
        assert.isDefined(exportedTombstone);
        assert.strictEqual(exportedTombstone?.status, "deleted");
        assert.strictEqual(exportedTombstone?.summary, "[deleted]");
        assert.strictEqual(exportedTombstone?.detail, "");

        // Explicit local-only global memories must never be auto-promoted when toggling sync on.
        const explicitPrivate = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "Explicitly local-only global note",
          propagationPolicy: "local-only",
        });
        yield* serverSettings.updateSettings({ botMemorySyncEnabled: false });
        const defaultLocal = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "Default local global note while sync off",
        });
        yield* serverSettings.updateSettings({ botMemorySyncEnabled: true });
        const promotedCount = yield* memory.promotePortableMemoriesForSync();
        assert.isAtLeast(promotedCount, 1);
        assert.strictEqual(
          (yield* memory.get(explicitPrivate.item!.id))?.propagationPolicy,
          "local-only",
        );
        assert.strictEqual(
          (yield* memory.get(defaultLocal.item!.id))?.propagationPolicy,
          "trusted-all",
        );

        // Pin budget reconciliation defers across active peer pulls so concurrent merges do not
        // prematurely unpin rows before later pages arrive, then reconciles once on completion.
        const remotePinRecords = Array.from({ length: 6 }, (_, index) => ({
          id: BotMemoryId.make(`mem-remote-pin-${index}`),
          scopeKind: "global" as const,
          scopeKey: "global",
          kind: "preference" as const,
          summary: `Remote pinned rule #${index}`,
          detail: "",
          pinned: true,
          status: "active" as const,
          supersededBy: null,
          trust: "user_explicit" as const,
          confidence: 0.95,
          sourceEnvironmentId: peerEnvId,
          propagationPolicy: "trusted-all" as const,
          hlcPhysicalMs: futureMs + 10_000 + index * 100,
          hlcLogical: 0,
          hlcEnvironmentId: peerEnvId,
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
        }));
        yield* memory.withSyncPull(
          Effect.gen(function* () {
            // Peer begins a multi-batch inbound push (`moreBatches: true`).
            yield* memory.applyRemoteSync(
              { records: remotePinRecords.slice(0, 4), moreBatches: true },
              peerEnvId,
            );
            // Pull snapshot and empty discovery from the same peer must NOT clear its active inbound marker.
            yield* memory.applyRemoteSync({ records: remotePinRecords.slice(4, 6) }, peerEnvId, {
              reconcilePins: false,
              isPullSnapshot: true,
            });
            yield* memory.applyRemoteSync({ records: [] }, peerEnvId);
            const midPullPins = yield* memory.list({ limit: 50 });
            assert.strictEqual(midPullPins.pinnedCount, 6);
          }),
        );
        // Pull exited, but peer's inbound push is still unfinished, so pins stay deferred.
        assert.strictEqual((yield* memory.list({ limit: 50 })).pinnedCount, 6);
        // Final inbound push batch completes peer's push and reconciles the pin budget once.
        yield* memory.applyRemoteSync({ records: [], moreBatches: false }, peerEnvId);
        const listAfterPins = yield* memory.list({ limit: 50 });
        assert.isAtMost(listAfterPins.pinnedCount, 5);
        assert.strictEqual(
          (yield* memory.get(BotMemoryId.make("mem-remote-pin-0")))?.pinned,
          false,
        );
        assert.strictEqual((yield* memory.get(BotMemoryId.make("mem-remote-pin-5")))?.pinned, true);
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect("rewards handoff memories idempotently on green supervised thread completion", () =>
    Effect.gen(function* () {
      const memory = yield* BotMemoryService.BotMemoryService;
      const evolution = yield* BotMemoryEvolutionService.BotMemoryEvolutionService;

      const created = yield* memory.mutate({
        action: "create",
        scopeKind: "global",
        kind: "lesson",
        summary: "Always run vp run check:changed before pushing",
      });
      const threadId = ThreadId.make("thread-handoff-green-1");
      const packed = yield* memory.packForHandoff({
        ids: [created.item!.id],
        mode: "router_selected",
        targetThreadId: threadId,
      });
      assert.strictEqual(packed.itemCount, 1);

      const firstReward = yield* evolution.recordHandoffOutcome({ targetThreadId: threadId });
      assert.strictEqual(firstReward, 1);
      const afterFirst = yield* memory.get(created.item!.id);
      assert.strictEqual(afterFirst?.helpfulCount, 1);

      // Repeated green runs on the same thread must not double-count the same handoff.
      const secondReward = yield* evolution.recordHandoffOutcome({ targetThreadId: threadId });
      assert.strictEqual(secondReward, 0);
      const afterSecond = yield* memory.get(created.item!.id);
      assert.strictEqual(afterSecond?.helpfulCount, 1);

      // Optimistic concurrency: stale expectedUpdatedAt must fail with conflict without clobbering.
      const staleUpdatedAt = created.item!.updatedAt;
      yield* TestClock.adjust("2 seconds");
      const freshUpdate = yield* memory.mutate({
        action: "update",
        id: created.item!.id,
        summary: "Updated check:changed rule",
      });
      assert.strictEqual(freshUpdate.item?.summary, "Updated check:changed rule");
      const conflictErr = yield* memory
        .mutate({
          action: "update",
          id: created.item!.id,
          summary: "Stale clobber attempt",
          expectedUpdatedAt: staleUpdatedAt,
        })
        .pipe(Effect.flip);
      assert.strictEqual(conflictErr.reason, "conflict");
      assert.strictEqual(
        (yield* memory.get(created.item!.id))?.summary,
        "Updated check:changed rule",
      );
    }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "guards write-time create and Dream Phase A/B against entity/polarity overwrites while preserving detail, trust, and pinned",
    () =>
      Effect.gen(function* () {
        let nextDreamReply: unknown = {
          merges: [],
          promotions: [],
          archiveIds: [],
          suggestedSkills: [],
        };
        const layer = makeTestLayers({ runnerReply: () => nextDreamReply });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const evolution = yield* BotMemoryEvolutionService.BotMemoryEvolutionService;

          // 1a: Create-time near-duplicate guard must NOT overwrite port 8081 with port 8082 or flip polarity.
          const port8081 = yield* memory.mutate({
            action: "create",
            scopeKind: "env",
            kind: "fact",
            summary: "本地开发环境核心后端微服务调试端口配置为 8081 启动前务必检查占用情况",
            detail: "payment-service",
          });
          const port8082 = yield* memory.mutate({
            action: "create",
            scopeKind: "env",
            kind: "fact",
            summary: "本地开发环境核心后端微服务调试端口配置为 8082 启动前务必检查占用情况",
            detail: "billing-service",
          });
          assert.notStrictEqual(port8081.item!.id, port8082.item!.id);
          assert.isTrue(
            hasNearDuplicateConflict(
              "生产网关发布务必开启健康检查探针",
              "生产网关发布禁止开启健康检查探针",
            ),
          );
          assert.isTrue(
            hasNearDuplicateConflict(
              "支付服务超时阈值按标准规范配置",
              "账单服务超时阈值按标准规范配置",
            ),
          );
          assert.isTrue(
            hasNearDuplicateConflict(
              "payments-api uses MySQL for integration tests",
              "payments-api uses PostgreSQL for integration tests",
            ),
          );
          // Ordinary English phrasing/plural tweaks must still allow near-duplicate merging.
          assert.isFalse(
            hasNearDuplicateConflict(
              "Always run vp run check:changed before pushing commits to origin",
              "Always run vp run check:changed before pushing changes to origin",
            ),
          );
          assert.isFalse(
            hasNearDuplicateConflict(
              "ProGuard rule for JNI callback",
              "ProGuard rules for JNI callbacks",
            ),
          );

          // Genuine near-duplicate without conflict merges detail and keeps higher trust.
          const dupBase = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: "提交代码与 PR 正文一律使用简体中文并保留规范前缀",
            detail: "conventional-commit",
            trust: "user_explicit",
          });
          const dupRefined = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: "提交代码与 PR 正文一律使用简体中文并保留规范前缀",
            detail: "pr-body-zh-cn",
            trust: "bot_observed",
          });
          assert.strictEqual(dupRefined.item!.id, dupBase.item!.id);
          assert.strictEqual(dupRefined.item!.trust, "user_explicit");
          assert.include(dupRefined.item!.detail, "conventional-commit");
          assert.include(dupRefined.item!.detail, "pr-body-zh-cn");

          // 1b: Dream Phase A adversarial pairs must have 0% false merges.
          const dbPrimary = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: "github.com/acme/pay",
            kind: "fact",
            summary: "核心业务数据库主库连接监听端口 5432 仅供生产写入流量使用",
          });
          const dbReplica = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: "github.com/acme/pay",
            kind: "fact",
            summary: "核心业务数据库备库连接监听端口 5433 仅供生产写入流量使用",
          });
          const polMust = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: "github.com/acme/pay",
            kind: "lesson",
            summary: "线上发布前务必开启网关幂等校验开关防止重复扣款",
          });
          const polForbid = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: "github.com/acme/pay",
            kind: "lesson",
            summary: "线上发布前禁止开启网关幂等校验开关防止重复扣款",
          });

          // 1c: Dream Phase A genuine duplicate (0.82 <= Jaccard < 0.85) preserves dup.detail and higher trust
          // even when the newer keeper has empty detail and lower trust.
          const phaseADupRich = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: "github.com/acme/pay",
            kind: "lesson",
            summary: "扣款链路灰度发布蓝绿切换观察窗口标准操作流程与回滚核查规范",
            detail: "port=9090; path=/etc/pay/canary.yaml",
            trust: "user_explicit",
            pinned: false,
          });
          yield* TestClock.adjust("5 seconds");
          const phaseAKeeperEmpty = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: "github.com/acme/pay",
            kind: "lesson",
            summary: "扣款链路灰度发布蓝绿切换观察窗口标准操作流程与回滚核查规范执行说明要点",
            detail: "",
            trust: "bot_observed",
            pinned: false,
          });
          assert.notStrictEqual(phaseADupRich.item!.id, phaseAKeeperEmpty.item!.id);

          // Phase A metadata-only merge (unchanged detail, only trust elevated) preserves keeper's embedding.
          const phaseAMetaDup = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: "github.com/acme/pay",
            kind: "lesson",
            summary: "支付清算对账任务定时重试队列幂等锁与报警分级标准配置说明",
            detail: "",
            trust: "user_explicit",
            pinned: false,
          });
          yield* TestClock.adjust("5 seconds");
          const phaseAMetaKeeper = yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: "github.com/acme/pay",
            kind: "lesson",
            summary: "支付清算对账任务定时重试队列幂等锁与报警分级标准配置说明执行细则项",
            detail: "",
            trust: "bot_observed",
            pinned: false,
          });
          assert.notStrictEqual(phaseAMetaDup.item!.id, phaseAMetaKeeper.item!.id);
          const store = yield* BotMemoryStore.BotMemoryStore;
          const keeperVec = quantizeEmbeddingInt8(makeBlockUnitVector([[0, 1]]));
          yield* store.updateEmbedding({
            id: phaseAMetaKeeper.item!.id,
            model: "local_onnx:test",
            dim: keeperVec.dim,
            bytes: keeperVec.bytes,
            scale: keeperVec.scale,
            nowIso: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          });

          // 1d: Dream Phase B merge inherits highest trust & pinned status.
          const phaseBPinnedSource = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: "铁律一：所有变更推送前必须执行 vp run check:changed",
            detail: "check-changed-gate",
            trust: "user_explicit",
            pinned: true,
          });
          const phaseBObservedSource = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: "补充观察：推送分支前先核对单测结果再发起合并请求",
            detail: "verify-tests-before-pr",
            trust: "bot_observed",
            pinned: false,
          });

          nextDreamReply = {
            merges: [
              {
                sourceIds: [
                  String(phaseBPinnedSource.item!.id),
                  String(phaseBObservedSource.item!.id),
                ],
                scopeKind: "global",
                scopeKey: "global",
                kind: "preference",
                summary: "推送变更和创建 PR 前必须执行 vp run check:changed 并核对单测全绿",
                detail: "",
              },
            ],
            promotions: [],
            archiveIds: [],
            suggestedSkills: [],
          };

          const dream = yield* evolution.runDream({ force: true });
          assert.isTrue(dream.ran);

          // Adversarial pairs remain active (0% false merge).
          assert.strictEqual((yield* memory.get(port8081.item!.id))?.status, "active");
          assert.strictEqual((yield* memory.get(port8082.item!.id))?.status, "active");
          assert.strictEqual((yield* memory.get(dbPrimary.item!.id))?.status, "active");
          assert.strictEqual((yield* memory.get(dbReplica.item!.id))?.status, "active");
          assert.strictEqual((yield* memory.get(polMust.item!.id))?.status, "active");
          assert.strictEqual((yield* memory.get(polForbid.item!.id))?.status, "active");

          // Phase A merged keeper (newer empty bot_observed) inherited dup's rich detail and user_explicit trust.
          const afterA1 = yield* memory.get(phaseADupRich.item!.id);
          const afterA2 = yield* memory.get(phaseAKeeperEmpty.item!.id);
          assert.strictEqual(afterA2?.status, "active");
          assert.strictEqual(afterA1?.status, "superseded");
          assert.include(afterA2?.detail ?? "", "port=9090");
          assert.strictEqual(afterA2?.trust, "user_explicit");

          const afterMetaKeeper = yield* memory.get(phaseAMetaKeeper.item!.id);
          assert.strictEqual(afterMetaKeeper?.trust, "user_explicit");
          assert.strictEqual((yield* memory.get(phaseAMetaDup.item!.id))?.status, "superseded");
          const preservedEmbeddings = yield* store.listActiveEmbeddingVectorsInScopes({
            scopes: [{ scopeKind: "repo", scopeKey: "github.com/acme/pay" }],
            activeModelId: "local_onnx:test",
          });
          assert.isTrue(preservedEmbeddings.some((row) => row.id === phaseAMetaKeeper.item!.id));

          // Phase B merged item inherited user_explicit trust, pinned=true, and source details.
          const supersededB1 = yield* memory.get(phaseBPinnedSource.item!.id);
          assert.strictEqual(supersededB1?.status, "superseded");
          assert.isNotNull(supersededB1?.supersededBy);
          const mergedB = yield* memory.get(supersededB1!.supersededBy!);
          assert.strictEqual(mergedB?.status, "active");
          assert.strictEqual(mergedB?.trust, "user_explicit");
          assert.strictEqual(mergedB?.pinned, true);
          assert.include(mergedB?.detail ?? "", "check-changed-gate");
          assert.include(mergedB?.detail ?? "", "verify-tests-before-pr");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "targets negative correction feedback only to topically relevant memories without collateral pauses",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:targeted-feedback");
        const layer = makeTestLayers({ runnerReply: () => ({ operations: [] }) });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const store = yield* BotMemoryStore.BotMemoryStore;
          const evolution = yield* BotMemoryEvolutionService.BotMemoryEvolutionService;

          const badObserved = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "默认自动合并所有草稿 PR 无需等待审查",
            trust: "bot_observed",
          });
          const innocentObserved = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "Android 模拟器本地调试日志存放在 /var/log/emulator.log",
            trust: "bot_observed",
          });
          const explicitRule = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "preference",
            summary: "草稿 PR 仅在人工确认后才允许进入合并队列",
            trust: "user_explicit",
          });

          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          yield* store.recordRecall({
            logId: "recall-collateral-test",
            threadId: botThreadId,
            memoryIds: [badObserved.item!.id, innocentObserved.item!.id, explicitRule.item!.id],
            channel: "search",
            nowIso,
          });

          // Vague correction with no topical entity must not penalize anything.
          yield* evolution.captureFromConversation({
            threadId: botThreadId,
            userText: "不对，不要这样！",
            assistantText: "明白。",
          });
          assert.strictEqual((yield* memory.get(badObserved.item!.id))?.contradictedCount, 0);
          assert.strictEqual((yield* memory.get(innocentObserved.item!.id))?.contradictedCount, 0);

          // 3 targeted corrections pause ONLY the bad bot_observed memory; innocent stays untouched.
          for (let round = 0; round < 3; round += 1) {
            yield* evolution.captureFromConversation({
              threadId: botThreadId,
              userText: "错了，不要自动合并草稿 PR！",
              assistantText: "抱歉，我停止自动合并草稿 PR。",
            });
          }
          const badAfter = yield* memory.get(badObserved.item!.id);
          const innocentAfter = yield* memory.get(innocentObserved.item!.id);
          const explicitAfter = yield* memory.get(explicitRule.item!.id);
          assert.strictEqual(badAfter?.status, "paused");
          assert.strictEqual(badAfter?.contradictedCount, 3);
          assert.strictEqual(innocentAfter?.status, "active");
          assert.strictEqual(innocentAfter?.contradictedCount, 0);
          assert.strictEqual(explicitAfter?.status, "active");
        }).pipe(Effect.provide(layer));
      }),
  );

  it("redacts all 12 credential classes including Slack, GitLab, Google AIza, and Chinese password sentences without harming normal prose", () => {
    // Assemble synthetic token shapes at runtime so GitHub push protection does not flag test fixtures.
    const slackTok = ["xoxb", "123456789012", "123456789012", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");
    const gitlabTok = ["glpat", "AbCdEfGhIjKlMnOpQrSt1234"].join("-");
    const googleTok = ["AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqeQe"].join("");
    const ghpTok = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    const awsTok = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const skTok = ["sk", "1234567890abcdefghijklmnop"].join("-");
    const antTok = ["sk", "ant", "api03", "1234567890abcdefghijklmnop"].join("-");
    const secrets: ReadonlyArray<readonly [string, string]> = [
      [`key ${skTok}`, "1234567890"],
      [`token ${ghpTok}`, "1234567890"],
      [`aws ${awsTok}`, awsTok],
      ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz1234", "abcdefghijklmnopqrstuvwxyz1234"],
      ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890", "eyJhbGci"],
      [
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----",
        "MIIEowIBAAK",
      ],
      ["db password=SuperSecretPassword99", "SuperSecretPassword99"],
      [`claude ${antTok}`, "api03"],
      [`slack bot ${slackTok}`, "123456789012"],
      [`gitlab ${gitlabTok}`, "AbCdEfGh"],
      [`gemini key ${googleTok}`, "SyDaGm"],
      ["测试环境管理员密码是 MyAdminPass2026! 请保密", "MyAdminPass2026!"],
      ["测试环境密码是 `MyAdminPass2026!` 请保密", "MyAdminPass2026!"],
    ];
    for (const [raw, sensitive] of secrets) {
      const cleaned = redactSensitiveMemoryText(raw);
      assert.notInclude(cleaned, sensitive);
    }

    const benign = "不要把密码硬编码到配置文件，密钥统一从系统 keychain 读取，密码策略是至少八位";
    assert.strictEqual(redactSensitiveMemoryText(benign), benign);
  });

  it.effect(
    "ranks scopes env > repo > tag > global, protects pinned items from recency decay, indexes 2-char ASCII past 300 rows, and enforces word boundaries & entity abstention",
    () =>
      Effect.gen(function* () {
        const memory = yield* BotMemoryService.BotMemoryService;
        const store = yield* BotMemoryStore.BotMemoryStore;
        const now = yield* DateTime.now;

        // 4a: Strict 4-tier scope weight order: env (1.30) > repo (1.25) > tag (1.15) > global (1.00)
        const repoKey = "github.com/acme/scope-order";
        const tagId = "tag:scope-order" as unknown as Parameters<
          typeof memory.search
        >[0]["tagIds"] extends ReadonlyArray<infer T> | undefined
          ? T
          : never;
        const sharedText = "统一网关路由熔断参数配置规范 alpha_circuit_limit";
        const mGlobal = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "lesson",
          summary: sharedText,
        });
        const mTag = yield* memory.mutate({
          action: "create",
          scopeKind: "tag",
          scopeKey: String(tagId),
          kind: "lesson",
          summary: sharedText,
        });
        const mRepo = yield* memory.mutate({
          action: "create",
          scopeKind: "repo",
          scopeKey: repoKey,
          kind: "lesson",
          summary: sharedText,
        });
        const mEnv = yield* memory.mutate({
          action: "create",
          scopeKind: "env",
          kind: "lesson",
          summary: sharedText,
        });
        const rankedScopes = yield* memory.search({
          query: "alpha_circuit_limit 熔断参数",
          repositoryKey: repoKey,
          tagIds: [tagId],
          limit: 4,
        });
        assert.deepStrictEqual(
          rankedScopes.items.map((item) => item.scopeKind),
          ["env", "repo", "tag", "global"],
        );
        assert.isTrue(
          [mEnv.item!.id, mRepo.item!.id, mTag.item!.id, mGlobal.item!.id].every((id) =>
            rankedScopes.items.some((item) => item.id === id),
          ),
        );

        // 4b: Pinned episode stays exempt from 365-day decay while unpinned episode decays.
        const pinnedEp = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "episode",
          summary: "核心架构演进里程碑 milestone_phoenix_v1 已归档待查",
          pinned: true,
        });
        const unpinnedEp = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "episode",
          summary: "普通临时排查里程碑 milestone_sparrow_v1 已归档待查",
          pinned: false,
        });
        const agedIso = IsoDateTime.make(DateTime.formatIso(DateTime.subtract(now, { days: 365 })));
        const agedMs = DateTime.toEpochMillis(DateTime.subtract(now, { days: 365 }));
        for (const agedId of [pinnedEp.item!.id, unpinnedEp.item!.id]) {
          yield* store.update(agedId, {
            hlcPhysicalMs: agedMs,
            hlcLogical: 0,
            hlcEnvironmentId: ENV_ID,
            nowIso: agedIso,
          });
        }
        const pinnedAgedRes = yield* memory.search({ query: "milestone_phoenix_v1" });
        assert.strictEqual(pinnedAgedRes.items[0]?.id, pinnedEp.item!.id);
        assert.isAbove(pinnedAgedRes.items[0]?.score ?? 0, 0.5);
        const unrelatedPinnedRes = yield* memory.search({ query: "完全无关的咖啡配方问题" });
        assert.isFalse(unrelatedPinnedRes.items.some((item) => item.id === pinnedEp.item!.id));

        // 3c: Right-boundary guard (java != javascript, name != namely) + long-query denominator cap.
        const jsItem = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "Frontend widgets are written in javascript with namely typed props",
        });
        const javaSearch = yield* memory.search({ query: "java" });
        assert.isFalse(javaSearch.items.some((item) => item.id === jsItem.item!.id));
        const nameSearch = yield* memory.search({ query: "name hamster" });
        assert.isFalse(nameSearch.items.some((item) => item.id === jsItem.item!.id));

        const longRule = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "preference",
          summary: "PR 标题和提交信息默认使用简体中文并遵循 conventional commit 规范",
        });
        const longQueryScore = scoreMemoryItem({
          item: longRule.item!,
          terms: tokenizeMemoryQuery(
            "请帮我检查当前仓库的 PR 标题和提交信息，同时核对流水线构建产物、灰度发布窗口、监控告警指标和回滚脚本细节",
          ),
          nowMs: DateTime.toEpochMillis(now),
        });
        assert.isAtLeast(longQueryScore, 0.22);

        // 5e: Entity-level abstention rejects numeric conflicts and zero-specific-match entity queries,
        // without harming normal coding prompts mentioning file paths, PR numbers, or English verbs.
        const cameraMem = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "User has been collecting vintage cameras for three months in a 20-gallon tank",
        });
        const browserTestRule = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "lesson",
          summary:
            "t3code 本地运行浏览器测试应使用 vp run test:browser:local 并确保组件测试使用 await using screen = await render(...)",
        });
        const i18nRule = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary:
            "t3code 修改 Web 或 Mobile 界面文案后需分别运行 vp run i18n:generate 补齐 zh.json 译文并用 vp run i18n:check 校验",
        });
        const proxyRule = yield* memory.mutate({
          action: "create",
          scopeKind: "env",
          kind: "fact",
          summary: "本机开发代理端口为 127.0.0.1:7890",
        });
        for (let i = 0; i < 6; i += 1) {
          yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: `Background routine note number ${i + 10} about daily gardening chores`,
          });
        }
        const gallonTankSearch = yield* memory.search({
          query: "How many fish are there in my 30-gallon tank?",
        });
        assert.isFalse(gallonTankSearch.items.some((item) => item.id === cameraMem.item!.id));
        const wrongPortSearch = yield* memory.search({
          query: "local proxy port 9999 configuration",
        });
        assert.isFalse(wrongPortSearch.items.some((item) => item.id === proxyRule.item!.id));
        const codingFilePrompt = yield* memory.search({
          query: "Fix TitleEditor.tsx and run browser test render",
        });
        assert.isTrue(codingFilePrompt.items.some((item) => item.id === browserTestRule.item!.id));
        const codingPathPrompt = yield* memory.search({
          query: "Update apps/web/src/Dialog.tsx UI copy and run i18n check",
        });
        assert.isTrue(codingPathPrompt.items.some((item) => item.id === i18nRule.item!.id));
        const prNumberPrompt = yield* memory.search({
          query: "Create PR #725 title and commit message language",
        });
        assert.isTrue(prNumberPrompt.items.some((item) => item.id === longRule.item!.id));
        const localProxyPrompt = yield* memory.search({ query: "local proxy" });
        assert.isTrue(localProxyPrompt.items.some((item) => item.id === proxyRule.item!.id));
        const chinesePrPrompt = yield* memory.search({ query: "write PR title in chinese" });
        assert.isTrue(chinesePrPrompt.items.some((item) => item.id === longRule.item!.id));

        // Dates, clock times, ticket IDs (`T3-456`), PR-dash (`PR-725`), and underscored IDs (`Pixel_API_36`)
        // must not trigger false numeric conflicts.
        const nightlyRule = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "preference",
          summary: "Nightly 发版产生 17 项产物后禁止自动重启升级本机 Desktop",
        });
        const androidSimRule = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "lesson",
          summary: "Android 模拟器 Pixel_API_36 并发测试必须串行执行",
        });
        const blueGreenRule = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "lesson",
          summary: "网关服务生产发布必须走蓝绿部署并观察 15 分钟再切流",
        });
        const datedQuery = yield* memory.search({
          query: "2026-12-27 10:30 Nightly 发版完成后要不要自动重启",
        });
        assert.isTrue(datedQuery.items.some((item) => item.id === nightlyRule.item!.id));
        const ticketQuery = yield* memory.search({
          query: "Fix issue T3-456 Android 模拟器并发测试",
        });
        assert.isTrue(ticketQuery.items.some((item) => item.id === androidSimRule.item!.id));
        const prDashQuery = yield* memory.search({
          query: "PR-725 网关服务生产发布用蓝绿部署还是 rolling update",
        });
        assert.isTrue(prDashQuery.items.some((item) => item.id === blueGreenRule.item!.id));
        const pythonRule = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "fact",
          summary: "Python 3.11 virtualenv uses uv with 30s timeout",
        });
        const versionQuery = yield* memory.search({ query: "python3.11 virtualenv" });
        assert.isTrue(versionQuery.items.some((item) => item.id === pythonRule.item!.id));
        assert.deepStrictEqual(
          tokenizeMemoryQuery("python3.11 virtualenv").factualNumericTokens,
          [],
        );
        assert.deepStrictEqual(
          tokenizeMemoryQuery("proxy incident 2026-04-01T14:30:05Z").factualNumericTokens,
          [],
        );
        const isoTsQuery = yield* memory.search({
          query: "本机代理端口 2026-04-01T14:30:05Z",
        });
        assert.isTrue(isoTsQuery.items.some((item) => item.id === proxyRule.item!.id));

        // Hyphenated repo names (`payments-api`) count subpart DF so rare query terms (`timeout`) rank #1.
        const hyphenRepo = "github.com/acme/payments-api";
        for (let i = 0; i < 7; i += 1) {
          yield* memory.mutate({
            action: "create",
            scopeKind: "repo",
            scopeKey: hyphenRepo,
            kind: "fact",
            summary: `payments-api routine status note #${i} about weekly ledger checks`,
          });
        }
        const timeoutRule = yield* memory.mutate({
          action: "create",
          scopeKind: "repo",
          scopeKey: hyphenRepo,
          kind: "lesson",
          summary: "Request timeout budget is 30 seconds for upstream gateway calls",
        });
        const timeoutSearch = yield* memory.search({
          query: "payments-api timeout",
          repositoryKey: hyphenRepo,
          limit: 5,
        });
        assert.strictEqual(timeoutSearch.items[0]?.id, timeoutRule.item!.id);

        // 3a: Old 2-char engineering ASCII ("R8", "PR") stays searchable via FTS5 even past 320 newer rows.
        const oldR8 = yield* memory.mutate({
          action: "create",
          scopeKind: "global",
          kind: "lesson",
          summary: "Android release artifact requires R8 keep rules for JNI callbacks",
        });
        const oldIso = IsoDateTime.make(DateTime.formatIso(DateTime.subtract(now, { days: 60 })));
        const oldMs = DateTime.toEpochMillis(DateTime.subtract(now, { days: 60 }));
        yield* store.update(oldR8.item!.id, {
          hlcPhysicalMs: oldMs,
          hlcLogical: 0,
          hlcEnvironmentId: ENV_ID,
          nowIso: oldIso,
        });
        for (let i = 0; i < 320; i += 1) {
          yield* store.insert({
            id: BotMemoryId.make(`filler-row-${i}`),
            scopeKind: "global",
            scopeKey: "global",
            kind: "fact",
            summary: `Synthetic filler memory entry #${i} without target acronym`,
            detail: "",
            pinned: false,
            status: "active",
            supersededBy: null,
            trust: "bot_observed",
            confidence: 0.7,
            sourceThreadId: null,
            sourceRunId: null,
            sourceEnvironmentId: ENV_ID,
            propagationPolicy: "local-only",
            hlcPhysicalMs: DateTime.toEpochMillis(now) + i,
            hlcLogical: 0,
            hlcEnvironmentId: ENV_ID,
            nowIso: IsoDateTime.make(DateTime.formatIso(DateTime.add(now, { seconds: i }))),
          });
        }
        const r8Search = yield* memory.search({ query: "R8", limit: 5 });
        assert.strictEqual(r8Search.items[0]?.id, oldR8.item!.id);
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it("filters Perception Gate noise, ranks FTS5 terms by distinctiveness, optimizes MMR diversity, and compacts handoff queries", () => {
    // 5a: Perception Gate rejects diagnostics, logs, temporary instructions, casual health remarks, and generic Q&A.
    assert.isFalse(
      detectCaptureSignal(
        "TypeError: Cannot read properties of undefined (reading 'default')\n    at render (src/app.tsx:42:10)",
        "Check null guards.",
      ),
    );
    assert.isFalse(
      detectCaptureSignal(
        "error TS2345: Argument of type 'string' is not assignable to parameter of type 'never'.",
        "Fix the type narrowing.",
      ),
    );
    assert.isFalse(
      detectCaptureSignal(
        "[DEBUG] 2026-12-27 avoid default fallback cache hit",
        "Logs look healthy.",
      ),
    );
    assert.isFalse(
      detectCaptureSignal(
        "src/foo.ts:12:5 warning Unused variable (rule: no-unused-vars)",
        "Remove the unused binding.",
      ),
    );
    assert.isFalse(detectCaptureSignal("这次先跳过单测，直接打个草稿看看", "好的，本次跳过。"));
    assert.isFalse(
      detectCaptureSignal(
        "Please write the summary in English just for today for this quick draft.",
        "Sure.",
      ),
    );
    assert.isFalse(detectCaptureSignal("北京降温了，出门注意保暖早点休息", "好的谢谢提醒！"));
    assert.isFalse(
      detectCaptureSignal(
        "Why does Go always recommend deferring file.Close()?",
        "In Go you should always defer Close to avoid descriptor leaks.",
      ),
    );

    // 5a: Captures short explicit commands and colloquial preferences / migrations.
    assert.isTrue(detectCaptureSignal("记住用中文", "好的"));
    assert.isTrue(detectCaptureSignal("一律用 pnpm", "收到"));
    assert.isTrue(
      detectCaptureSignal("我们的测试数据库已经迁到 PostgreSQL 16 了，跑在 5433 端口", "了解。"),
    );
    assert.isTrue(
      detectCaptureSignal(
        "We switched to pnpm and migrated billing jobs to Postgres 16.",
        "Got it.",
      ),
    );
    assert.isTrue(detectCaptureSignal("平时沟通我喜欢简洁直给的风格", "好的。"));
    // Legitimate English standing rules starting with Error/Debug must not be stripped as logs.
    assert.isTrue(
      detectCaptureSignal(
        "Error messages shown to users must never include stack traces",
        "Got it.",
      ),
    );
    assert.isTrue(detectCaptureSignal("Debug builds must always use port 8081", "Got it."));
    assert.isTrue(
      detectCaptureSignal("Error-handling must always return structured codes", "Got it."),
    );
    assert.isTrue(
      detectCaptureSignal("Debug-mode flags must never be enabled in production", "Got it."),
    );
    assert.isTrue(detectCaptureSignal("Trace-id headers must always be propagated", "Got it."));
    // Pasted stack traces and fenced code blocks must not trigger detectCorrectionSignal or penalize memories.
    const stackCorrectionNoise =
      "TypeError: wrong argument passed to vp run check:changed\n    at run (src/cli.ts:12:4)";
    assert.isFalse(detectCorrectionSignal(stackCorrectionNoise));
    assert.isFalse(
      isCorrectionRelevantToMemory(stackCorrectionNoise, {
        summary: "推送前必须运行 vp run check:changed",
        detail: "",
      }),
    );
    assert.isFalse(detectCorrectionSignal("```ts\n// should be using vp run check:changed\n```"));
    // Word-bounded scaffold stripping preserves words containing stop/must/never (`backstop`).
    assert.isTrue(
      isCorrectionRelevantToMemory("不对，不要用 backstop", {
        summary: "UI 截图回归测试默认使用 backstop",
        detail: "",
      }),
    );
    // Bare thread IDs before a prose colon do not capture the trailing colon.
    assert.deepStrictEqual(
      extractReferencedLocalThreadIds(
        "thread:worker-1: fix payments-api and mcp:launch:0a5a281f: verify CI",
        ENV_ID,
        ThreadId.make("bot:main"),
      ),
      [ThreadId.make("thread:worker-1"), ThreadId.make("mcp:launch:0a5a281f")],
    );

    // 3b: buildFts5OrQuery defaults to maxTerms=24, keeps literal short terms ahead of expanded aliases,
    // and ignores 2-letter stopwords like "vs" without triggering fallback scans.
    const manyTerms = [
      ...Array.from({ length: 28 }, (_, i) => `commonword${String.fromCharCode(97 + (i % 26))}`),
      "pixel_api_36",
      "r8",
    ];
    const ftsQuery = buildFts5OrQuery(manyTerms);
    assert.isNotNull(ftsQuery);
    assert.strictEqual(ftsQuery!.split(" OR ").length, 24);
    assert.include(ftsQuery!, '"pixel_api_36"');
    assert.include(ftsQuery!, '"r8"');

    const literalFirstQuery = buildFts5OrQuery(
      ["mcp", "ssh", "wal", "cors"],
      24,
      Array.from({ length: 30 }, (_, i) => `longexpandedconceptsynonym${i}`),
    );
    assert.isNotNull(literalFirstQuery);
    assert.include(literalFirstQuery!, '"mcp"');
    assert.include(literalFirstQuery!, '"ssh"');
    assert.include(literalFirstQuery!, '"wal"');
    assert.include(literalFirstQuery!, '"cors"');
    assert.isFalse(tokenizeMemoryQuery("PostgreSQL vs MySQL").hasUnindexedShortToken);

    // 2a: applyMmr preserves top item and promotes distinct constraint over near-duplicates.
    const nowIso = IsoDateTime.make("2026-12-27T00:00:00.000Z");
    const makeCandidate = (id: string, summary: string, score: number) => ({
      item: {
        id: BotMemoryId.make(id),
        scopeKind: "global" as const,
        scopeKey: "global",
        kind: "lesson" as const,
        summary,
        detail: "",
        pinned: false,
        status: "active" as const,
        supersededBy: null,
        trust: "user_explicit" as const,
        confidence: 0.9,
        recallCount: 0,
        helpfulCount: 0,
        contradictedCount: 0,
        lastRecalledAt: null,
        sourceThreadId: null,
        sourceRunId: null,
        sourceEnvironmentId: ENV_ID,
        propagationPolicy: "local-only" as const,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      },
      score,
    });
    const mmrOut = applyMmr(
      [
        makeCandidate("dup1", "生产环境网关发布必须采用蓝绿部署并观察 15 分钟", 0.95),
        makeCandidate("dup2", "生产环境网关发布必须采用蓝绿部署并观察 15 分钟后再切流", 0.93),
        makeCandidate("dup3", "生产环境网关发布必须采用蓝绿部署并观察 15 分钟确认指标", 0.91),
        makeCandidate("distinct", "生产网关回滚前需先校验 Redis 幂等键和连接池配额", 0.85),
      ],
      2,
    );
    assert.strictEqual(mmrOut[0]?.item.id, "dup1");
    assert.strictEqual(mmrOut[1]?.item.id, "distinct");

    // 5e: Hybrid router mode rejects flat anisotropic queries while retaining sharp OOD peaks.
    const flatQuery = quantizeEmbeddingInt8(makeBlockUnitVector([[0, 1]]));
    const hub = 0.83;
    const ortho = Math.sqrt(1 - hub * hub);
    const hybridCandidates = Array.from({ length: 6 }, (_, idx) => ({
      item: makeCandidate(`h-${idx}`, `Unrelated background item #${idx}`, 0).item,
      sparseScore: 0,
      embedding: {
        model: "local_onnx:test",
        ...quantizeEmbeddingInt8(
          makeBlockUnitVector([
            [0, hub],
            [idx + 1, ortho],
          ]),
        ),
      },
    }));
    const flatRouterRes = fuseHybridMemories({
      candidates: hybridCandidates,
      queryEmbedding: flatQuery,
      activeModelId: "local_onnx:test",
      gateMode: "router",
      minSparseScore: 0.22,
      limit: 5,
    });
    assert.strictEqual(flatRouterRes.length, 0);

    // 5d: extractHandoffSearchQuery strips code blocks and bounds long prompts cleanly.
    const longPrompt = [
      "# Fix Android R8 ProGuard crash",
      "",
      "Investigate JNI callback stripping in `mobile-sdk` release AAR builds.",
      "```kotlin",
      "class HugeCodeBlock { " + "val x = 1; ".repeat(80) + "}",
      "```",
      "Checklist: " + "verify build step ".repeat(60),
    ].join("\n");
    const compact = extractHandoffSearchQuery(longPrompt, "Fix R8 crash");
    assert.isAtMost(compact.length, 320);
    assert.include(compact, "R8");
    assert.include(compact, "mobile-sdk");
    assert.notInclude(compact, "HugeCodeBlock");
  });

  it.effect(
    "captures early high-signal rules beyond 8-message window in Pre-Compaction Flush without re-penalizing recalled memories, resolves real repo past Bot scratch folder, and records idempotent handoff recall",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("bot:compaction-window");
        const workerThreadId = ThreadId.make("mcp:launch:0a5a281f8123ea15a302a41fa0cd5b9a");
        const childThreadId = ThreadId.make("thread:delegated-child-1");
        const botScratchProjectId = ProjectId.make("proj:bot-scratch");
        const projectId = ProjectId.make("proj:t3code-flush");
        const repoKey = "github.com/acme/t3code";
        let capturedPrompt = "";

        const msgs: Array<{
          readonly id: MessageId;
          readonly role: "user" | "assistant";
          readonly text: string;
        }> = [
          {
            id: MessageId.make("u1"),
            role: "user",
            text: `铁律记住：本仓库 PR 一律先跑 vp run check:changed 与 ponytail-review 再验收（参考 [CI 任务](t3-thread://v2/${String(ENV_ID)}/${String(workerThreadId)})）`,
          },
          { id: MessageId.make("a1"), role: "assistant", text: "好的，已记住这条核心规范。" },
          {
            id: MessageId.make("u-old-corr"),
            role: "user",
            text: "不对，不要用 npm 安装依赖，统一用 vp i！",
          },
          { id: MessageId.make("a-old-corr"), role: "assistant", text: "明白，改用 vp i。" },
          ...Array.from({ length: 10 }, (_, idx) => [
            {
              id: MessageId.make(`u-pad-${idx}`),
              role: "user" as const,
              text: `第 ${idx + 2} 轮日常状态跟进：检查子任务进度 #${idx}`,
            },
            {
              id: MessageId.make(`a-pad-${idx}`),
              role: "assistant" as const,
              text: `子任务 #${idx} 正在运行中。`,
            },
          ]).flat(),
          {
            id: MessageId.make("u-last"),
            role: "user",
            text: "另外平时进度汇报尽量保持三条以内要点即可",
          },
          { id: MessageId.make("a-last"), role: "assistant", text: "收到，保持简短。" },
        ];

        const testLayer = makeTestLayers({
          settings: { botThreadMemoryHandoff: "auto" },
          runnerReply: (prompt) => {
            capturedPrompt = prompt;
            return {
              operations: [
                {
                  op: "add",
                  scopeKind: "repo",
                  scopeKey: repoKey,
                  kind: "lesson",
                  summary: "PR 验收前必须先跑 vp run check:changed 与 ponytail-review",
                },
              ],
            };
          },
          projectMap: new Map([
            [
              botScratchProjectId,
              {
                id: botScratchProjectId,
                workspaceRoot: "/tmp/t3-bot-scratch",
                repositoryIdentity: null,
              },
            ],
            [
              projectId,
              {
                id: projectId,
                workspaceRoot: "/work/t3code",
                repositoryIdentity: { canonicalKey: repoKey, origin: `https://${repoKey}.git` },
              },
            ],
          ]),
          messagesByThread: new Map([[botThreadId, msgs]]),
          projectByThread: new Map([
            [botThreadId, botScratchProjectId],
            [workerThreadId, projectId],
          ]),
        });

        yield* Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const store = yield* BotMemoryStore.BotMemoryStore;
          const evolution = yield* BotMemoryEvolutionService.BotMemoryEvolutionService;
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));

          // Seed a previously recalled memory matching the old correction turn: compaction flush must NOT re-penalize it.
          const existingPkgRule = yield* memory.mutate({
            action: "create",
            scopeKind: "global",
            kind: "fact",
            summary: "旧习惯曾误用 npm 安装依赖",
            trust: "bot_observed",
          });
          yield* store.recordRecall({
            logId: "recall-before-compaction",
            threadId: botThreadId,
            memoryIds: [existingPkgRule.item!.id],
            channel: "search",
            nowIso,
          });

          const flushed = yield* evolution.flushBeforeBotCompaction(botThreadId);
          assert.strictEqual(flushed.addedCount, 1);
          assert.strictEqual(flushed.contradictedCount, 0);
          assert.strictEqual((yield* memory.get(existingPkgRule.item!.id))?.contradictedCount, 0);
          assert.include(capturedPrompt, "铁律记住");
          assert.include(capturedPrompt, "三条以内要点");
          assert.include(capturedPrompt, repoKey);
          assert.notInclude(capturedPrompt, "folder:");

          // Extracted fact from compaction flush stays `bot_observed` (not inflated to `user_correction`).
          const rule = (yield* memory.list({ scopeKind: "repo", scopeKey: repoKey })).items[0]!;
          assert.strictEqual(rule.trust, "bot_observed");
          assert.strictEqual(rule.recallCount, 0);

          // 5d: BotMemoryService.packForHandoff compacts verbose auto-handoff prompts internally.
          const longAutoPrompt = [
            "# PR check gate",
            "",
            "Run `vp run check:changed` and `ponytail-review` before opening PR.",
            "```ts",
            "const noise = " + "'x'.repeat(200); ".repeat(40),
            "```",
            "Checklist: " + "verify build step ".repeat(60),
          ].join("\n");
          const autoPacked = yield* memory.packForHandoff({
            query: longAutoPrompt,
            title: "PR check:changed & ponytail-review",
            projectId,
            mode: "auto",
          });
          assert.include(autoPacked.memoryIds, rule.id);

          // 5d: recordHandoffRecall increments recallCount idempotently and feeds recordHandoffOutcome.
          yield* memory.recordHandoffRecall({
            threadId: childThreadId,
            memoryIds: [rule.id],
            mode: "auto",
            handoffId: "handoff-idempotent-1",
          });
          yield* memory.recordHandoffRecall({
            threadId: childThreadId,
            memoryIds: [rule.id],
            mode: "auto",
            handoffId: "handoff-idempotent-1",
          });
          assert.strictEqual((yield* memory.get(rule.id))?.recallCount, 1);

          const rewarded = yield* evolution.recordHandoffOutcome({ targetThreadId: childThreadId });
          assert.strictEqual(rewarded, 1);
          assert.strictEqual((yield* memory.get(rule.id))?.helpfulCount, 1);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "passes real fault summaries on lane recovery and inferred project scope on Router Bot turns in BotWatchReactor",
    () =>
      Effect.gen(function* () {
        const botThreadId = ThreadId.make("thread:bot-reactor-mem");
        const workerThreadId = ThreadId.make("550e8400-e29b-41d4-a716-446655440000");
        const subagentChildThreadId = ThreadId.make("thread:delegated-child-reward");
        const botProjectId = ProjectId.make("project:bot-scratch");
        const apiProjectId = ProjectId.make("project:short-api");
        const projectId = ProjectId.make("project:payments-api");
        const userMsgId = MessageId.make("msg:router-user-1");
        const sentencePeriodUserMsgId = MessageId.make("msg:router-user-period");
        const linkedTurnUserMsgId = MessageId.make("msg:router-user-linked");
        const globalUserMsgId = MessageId.make("msg:router-user-global");
        const now = yield* DateTime.now;
        const nowIso = IsoDateTime.make(DateTime.formatIso(now));

        const recoveryCalls =
          yield* Queue.unbounded<
            Parameters<
              BotMemoryEvolutionService.BotMemoryEvolutionService["Service"]["captureFromLaneRecovery"]
            >[0]
          >();
        const conversationCalls =
          yield* Queue.unbounded<
            Parameters<
              BotMemoryEvolutionService.BotMemoryEvolutionService["Service"]["captureFromConversation"]
            >[0]
          >();
        const handoffOutcomeCalls =
          yield* Queue.unbounded<
            Parameters<
              BotMemoryEvolutionService.BotMemoryEvolutionService["Service"]["recordHandoffOutcome"]
            >[0]
          >();
        const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        let observedRecoveryRecordsFilter: unknown = null;

        const botShell = {
          id: botThreadId,
          projectId: botProjectId,
          title: "Bot",
          archivedAt: null,
          deletedAt: null,
          settledAt: null,
          settledOverride: null,
          lineage: { relationshipToParent: null, sideChat: false, workflowStep: false },
          pullRequests: [],
        } as unknown as OrchestrationV2ThreadShell;

        const workerShell = {
          id: workerThreadId,
          projectId,
          title: "Fix payments CI",
          archivedAt: null,
          deletedAt: null,
          settledAt: null,
          settledOverride: null,
          latestRunId: RunId.make("run:fail-1"),
          activeRunId: null,
          pendingRuntimeRequest: null,
          pendingBackgroundTasks: [],
          runningSubagentCount: 0,
          status: "failed",
          lastError: null,
          lastErrorClass: null,
          lineage: { relationshipToParent: null, sideChat: false, workflowStep: false },
          pullRequests: [],
        } as unknown as OrchestrationV2ThreadShell;

        const reactorLayer = BotWatchReactor.layer.pipe(
          Layer.provideMerge(MilestoneHub.layer),
          Layer.provide(
            Layer.succeed(Orchestrator.OrchestratorV2, {
              streamDomainEvents: Stream.fromQueue(domainEvents),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
            } as unknown as Orchestrator.OrchestratorV2["Service"]),
          ),
          Layer.provide(
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              getThreadShell: (id: ThreadId) =>
                Effect.succeed(
                  id === workerThreadId ? workerShell : id === botThreadId ? botShell : null,
                ),
              getThreadRecords: (id: ThreadId, _kinds: unknown, filter: unknown) => {
                if (id === workerThreadId) {
                  observedRecoveryRecordsFilter = filter;
                  return Effect.succeed({
                    messages: [
                      {
                        id: MessageId.make("msg:worker-fix"),
                        role: "assistant",
                        text: "Annotated the new Bot tool with botCallersOnly and re-ran AgentContextBudget.test.ts green.",
                        createdAt: now,
                      },
                    ],
                    runs: [],
                    turnItems: [
                      {
                        id: "item:err-1",
                        type: "error",
                        failure: {
                          message:
                            "CI failed: AgentContextBudget mcpToolListJsonBytes exceeded by 412 bytes",
                        },
                        updatedAt: now,
                      },
                    ],
                  } as never);
                }
                return Effect.succeed({
                  messages: [
                    {
                      id: userMsgId,
                      role: "user",
                      text: "以后 Bot 给 payments-api 仓库集成测试统一连接 PostgreSQL 16 端口 5433",
                      createdAt: now,
                    },
                    {
                      id: MessageId.make("msg:router-asst-1"),
                      role: "assistant",
                      text: "好的，已记住 payments-api 使用 PostgreSQL 16。",
                      createdAt: DateTime.add(now, { seconds: 1 }),
                    },
                    {
                      id: sentencePeriodUserMsgId,
                      role: "user",
                      text: "Always run pnpm test in payments-api.",
                      createdAt: DateTime.add(now, { seconds: 1 }),
                    },
                    {
                      id: globalUserMsgId,
                      role: "user",
                      text: "以后 Bot 回复一律使用简体中文",
                      createdAt: DateTime.add(now, { seconds: 2 }),
                    },
                    {
                      id: MessageId.make("msg:router-asst-2"),
                      role: "assistant",
                      text: "好的，收到。",
                      createdAt: DateTime.add(now, { seconds: 3 }),
                    },
                    {
                      id: linkedTurnUserMsgId,
                      role: "user",
                      text: `记住 [支付 CI](t3-thread://v2/${String(ENV_ID)}/${String(workerThreadId)}) 对应仓库一律开启幂等校验`,
                      createdAt: DateTime.add(now, { seconds: 4 }),
                    },
                    {
                      id: MessageId.make("msg:router-asst-3"),
                      role: "assistant",
                      text: "明白，已记录。",
                      createdAt: DateTime.add(now, { seconds: 5 }),
                    },
                  ],
                } as never);
              },
            } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          ),
          Layer.provide(
            Layer.succeed(ProjectService.ProjectService, {
              snapshot: Effect.succeed({
                projects: [
                  {
                    id: botProjectId,
                    title: "Bot",
                    workspaceRoot: "/tmp/t3/bot",
                    deletedAt: null,
                    repositoryIdentity: null,
                  },
                  {
                    id: apiProjectId,
                    title: "api",
                    workspaceRoot: "/work/api",
                    deletedAt: null,
                    repositoryIdentity: {
                      canonicalKey: "github.com/acme/api",
                      origin: "https://github.com/acme/api.git",
                    },
                  },
                  {
                    id: projectId,
                    title: "payments-api",
                    workspaceRoot: "/work/payments-api",
                    deletedAt: null,
                    repositoryIdentity: {
                      canonicalKey: "github.com/acme/payments-api",
                      origin: "https://github.com/acme/payments-api.git",
                    },
                  },
                ],
              }),
            } as unknown as ProjectService.ProjectService["Service"]),
          ),
          Layer.provide(
            Layer.succeed(BotMemoryEvolutionService.BotMemoryEvolutionService, {
              captureFromLaneRecovery: (
                input: Parameters<
                  BotMemoryEvolutionService.BotMemoryEvolutionService["Service"]["captureFromLaneRecovery"]
                >[0],
              ) =>
                Queue.offer(recoveryCalls, input).pipe(
                  Effect.as({
                    ran: true,
                    addedCount: 1,
                    supersededCount: 0,
                    mergedCount: 0,
                    contradictedCount: 0,
                  }),
                ),
              captureFromConversation: (
                input: Parameters<
                  BotMemoryEvolutionService.BotMemoryEvolutionService["Service"]["captureFromConversation"]
                >[0],
              ) =>
                Queue.offer(conversationCalls, input).pipe(
                  Effect.as({
                    ran: true,
                    addedCount: 1,
                    supersededCount: 0,
                    mergedCount: 0,
                    contradictedCount: 0,
                  }),
                ),
              recordHandoffOutcome: (
                input: Parameters<
                  BotMemoryEvolutionService.BotMemoryEvolutionService["Service"]["recordHandoffOutcome"]
                >[0],
              ) => Queue.offer(handoffOutcomeCalls, input).pipe(Effect.as(1)),
            } as unknown as BotMemoryEvolutionService.BotMemoryEvolutionService["Service"]),
          ),
          Layer.provide(
            ServerSettings.layerTest({
              botEnabled: true,
              botThreadId,
              botGlobalSupervision: true,
              botAutoRemediate: true,
              botAutoMemoryCapture: true,
              botExcludedThreadIds: [],
              botWatchedThreadIds: [workerThreadId],
            }),
          ),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(ENV_ID),
            } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
          ),
          Layer.provide(
            Layer.succeed(BotService.BotService, {} as unknown as BotService.BotService["Service"]),
          ),
          Layer.provide(NodeCrypto.layer),
        );

        yield* Effect.gen(function* () {
          const hub = yield* MilestoneHub.MilestoneHub;
          const reactor = yield* BotWatchReactor.BotWatchReactor;
          yield* reactor.start();

          // 1) Failed run with null `lastError` falls through to indexed `error` turnItems (filtered query).
          yield* hub.publish({
            id: MilestoneId.make("m:fail-1"),
            type: "thread.run_settled",
            occurredAt: nowIso,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make("run:fail-1"),
            outcome: "failed",
          } satisfies MilestoneEvent);

          yield* hub.publish({
            id: MilestoneId.make("m:ok-2"),
            type: "thread.run_settled",
            occurredAt: nowIso,
            projectId,
            threadId: workerThreadId,
            parentThreadId: null,
            actor: { type: "agent" },
            isSubagentChild: false,
            runId: RunId.make("run:ok-2"),
            outcome: "completed",
          } satisfies MilestoneEvent);

          const recovery = yield* Queue.take(recoveryCalls);
          assert.strictEqual(recovery.projectId, projectId);
          assert.include(recovery.faultSummary, "AgentContextBudget mcpToolListJsonBytes");
          assert.include(recovery.resolutionSummary, "botCallersOnly");
          assert.deepStrictEqual(observedRecoveryRecordsFilter, {
            recentMessageLimit: 6,
            runStatuses: ["failed"],
            turnItemTypes: ["error"],
          });

          // 2) Router Bot turn mentioning "Bot" and "payments-api" resolves ONLY `payments-api`
          // (never colliding with Bot's own scratch folder or substring project `api`).
          // Follow-up `run.updated` events for the same completed run (e.g. post-turn checkpoint
          // capture) must not trigger duplicate captures.
          yield* Queue.offer(domainEvents, {
            id: "ev:bot-turn-1",
            type: "run.updated",
            threadId: botThreadId,
            occurredAt: now,
            payload: {
              id: RunId.make("run:bot-turn-1"),
              threadId: botThreadId,
              status: "completed",
              userMessageId: userMsgId,
              startedAt: now,
              completedAt: now,
            },
          } as unknown as OrchestrationV2DomainEvent);
          yield* Queue.offer(domainEvents, {
            id: "ev:bot-turn-1-checkpoint",
            type: "run.updated",
            threadId: botThreadId,
            occurredAt: now,
            payload: {
              id: RunId.make("run:bot-turn-1"),
              threadId: botThreadId,
              status: "completed",
              userMessageId: userMsgId,
              startedAt: now,
              completedAt: now,
            },
          } as unknown as OrchestrationV2DomainEvent);

          const capturedTurn = yield* Queue.take(conversationCalls);
          assert.strictEqual(capturedTurn.runId, RunId.make("run:bot-turn-1"));
          assert.strictEqual(capturedTurn.projectId, projectId);
          assert.include(capturedTurn.userText, "PostgreSQL 16");

          yield* Queue.offer(domainEvents, {
            id: "ev:bot-turn-1-late",
            type: "run.updated",
            threadId: botThreadId,
            occurredAt: now,
            payload: {
              id: RunId.make("run:bot-turn-1"),
              threadId: botThreadId,
              status: "completed",
              userMessageId: userMsgId,
              startedAt: now,
              completedAt: now,
            },
          } as unknown as OrchestrationV2DomainEvent);

          // 2b) Sentence-ending period after repo name (`payments-api.`) still resolves projectId.
          yield* Queue.offer(domainEvents, {
            id: "ev:bot-turn-period",
            type: "run.updated",
            threadId: botThreadId,
            occurredAt: DateTime.add(now, { seconds: 1 }),
            payload: {
              id: RunId.make("run:bot-turn-period"),
              threadId: botThreadId,
              status: "completed",
              userMessageId: sentencePeriodUserMsgId,
              startedAt: DateTime.add(now, { seconds: 1 }),
              completedAt: DateTime.add(now, { seconds: 1 }),
            },
          } as unknown as OrchestrationV2DomainEvent);

          const capturedPeriodTurn = yield* Queue.take(conversationCalls);
          assert.strictEqual(capturedPeriodTurn.runId, RunId.make("run:bot-turn-period"));
          assert.strictEqual(capturedPeriodTurn.projectId, projectId);

          // 3) Global Bot rule mentioning "Bot" must NOT scope to the Bot's scratch project.
          yield* Queue.offer(domainEvents, {
            id: "ev:bot-turn-2",
            type: "run.updated",
            threadId: botThreadId,
            occurredAt: DateTime.add(now, { seconds: 3 }),
            payload: {
              id: RunId.make("run:bot-turn-2"),
              threadId: botThreadId,
              status: "completed",
              userMessageId: globalUserMsgId,
              startedAt: DateTime.add(now, { seconds: 2 }),
              completedAt: DateTime.add(now, { seconds: 3 }),
            },
          } as unknown as OrchestrationV2DomainEvent);

          const capturedGlobalTurn = yield* Queue.take(conversationCalls);
          assert.isUndefined(capturedGlobalTurn.projectId);

          // 4) Real `t3-thread://v2/...` UUID thread link resolves projectId without repeating repo name.
          yield* Queue.offer(domainEvents, {
            id: "ev:bot-turn-3",
            type: "run.updated",
            threadId: botThreadId,
            occurredAt: DateTime.add(now, { seconds: 5 }),
            payload: {
              id: RunId.make("run:bot-turn-3"),
              threadId: botThreadId,
              status: "completed",
              userMessageId: linkedTurnUserMsgId,
              startedAt: DateTime.add(now, { seconds: 4 }),
              completedAt: DateTime.add(now, { seconds: 5 }),
            },
          } as unknown as OrchestrationV2DomainEvent);

          const capturedLinkedTurn = yield* Queue.take(conversationCalls);
          assert.strictEqual(capturedLinkedTurn.runId, RunId.make("run:bot-turn-3"));
          assert.strictEqual(capturedLinkedTurn.projectId, projectId);
          assert.strictEqual(yield* Queue.size(conversationCalls), 0);

          // 5) Delegated subagent child (`isSubagentChild: true`) spawned by Bot rewards handoff memories on completion.
          yield* hub.publish({
            id: MilestoneId.make("m:subagent-ok-1"),
            type: "thread.run_settled",
            occurredAt: nowIso,
            projectId,
            threadId: subagentChildThreadId,
            parentThreadId: botThreadId,
            actor: { type: "agent" },
            isSubagentChild: true,
            runId: RunId.make("run:subagent-ok-1"),
            outcome: "completed",
          } satisfies MilestoneEvent);

          // Drain the earlier worker completion reward first, then verify the subagent child reward arrives.
          const firstReward = yield* Queue.take(handoffOutcomeCalls);
          const secondReward = yield* Queue.take(handoffOutcomeCalls);
          assert.deepStrictEqual(
            [firstReward.targetThreadId, secondReward.targetThreadId].toSorted(),
            [subagentChildThreadId, workerThreadId].toSorted(),
          );
        }).pipe(Effect.provide(reactorLayer));
      }),
  );

  it.effect(
    "BotMemorySyncService treats plain HTTP 403/401 bridge rejections as non-retryable authorization rejections and cools down automatic retries",
    () =>
      Effect.gen(function* () {
        const peerEnvId = EnvironmentId.make("env-peer-bridge-403");
        const firstAttempt = yield* Deferred.make<void>();
        const inFlightDirtyScheduled = yield* Deferred.make<void>();
        const releaseFirstAttempt = yield* Deferred.make<void>();
        const secondAttempt = yield* Deferred.make<void>();
        const inFlightResetScheduled = yield* Deferred.make<void>();
        const releaseSecondAttempt = yield* Deferred.make<void>();
        const thirdAttempt = yield* Deferred.make<void>();
        const thirdOutcomeDone = yield* Deferred.make<void>();
        const fourthAttempt = yield* Deferred.make<void>();
        const linkEventQueue = yield* Queue.unbounded<EnvironmentId>();
        const requestUrls: Array<string> = [];
        const recordedErrors: Array<string | null> = [];
        let scheduleSpanCount = 0;
        let outcomeSpanCount = 0;

        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "BotMemorySyncService.schedulePeerSync") {
              const index = ++scheduleSpanCount;
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                if (index === 2) Deferred.doneUnsafe(inFlightDirtyScheduled, Effect.void);
                if (index === 5) Deferred.doneUnsafe(inFlightResetScheduled, Effect.void);
              };
            } else if (options.name === "BotMemorySyncService.syncWithPeerOutcome") {
              const index = ++outcomeSpanCount;
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                if (index === 3) Deferred.doneUnsafe(thirdOutcomeDone, Effect.void);
              };
            }
            return span;
          },
        });

        const mockHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const attemptNumber = requestUrls.length + 1;
            requestUrls.push(request.url);
            if (attemptNumber === 1) {
              yield* Deferred.succeed(firstAttempt, undefined);
              yield* Deferred.await(releaseFirstAttempt);
            } else if (attemptNumber === 2) {
              yield* Deferred.succeed(secondAttempt, undefined);
              yield* Deferred.await(releaseSecondAttempt);
            } else if (attemptNumber === 3) {
              yield* Deferred.succeed(thirdAttempt, undefined);
            } else if (attemptNumber === 4) {
              yield* Deferred.succeed(fourthAttempt, undefined);
            }
            return HttpClientResponse.fromWeb(request, new Response("Forbidden", { status: 403 }));
          }),
        );

        const peerLinksStub = Layer.succeed(PeerLinks.PeerLinks, {
          names: Effect.succeed([{ environmentId: peerEnvId, name: "Peer Bridge" }]),
          linkEvents: Stream.fromQueue(linkEventQueue),
          resolve: () =>
            Effect.succeed({
              environmentId: peerEnvId,
              url: "https://relay.example.test/api/ssh-bridge/bridge1234",
              accessToken: "peer-access-token",
              bridgeToken: "t3br_peer_token",
              link: { access: "full-access" },
            }),
          recordOutcome: (_id: EnvironmentId, outcome: { readonly error: string | null }) =>
            Effect.sync(() => {
              recordedErrors.push(outcome.error);
            }),
        } as unknown as PeerLinks.PeerLinks["Service"]);

        const envStub = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(ENV_ID),
          getDescriptor: Effect.succeed({ environmentId: ENV_ID }),
        } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

        const syncLayer = BotMemorySyncService.layer.pipe(
          Layer.provideMerge(
            makeTestLayers({
              settings: { botMemorySyncEnabled: true },
            }),
          ),
          Layer.provideMerge(peerLinksStub),
          Layer.provideMerge(envStub),
          Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, mockHttpClient)),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const memory = yield* BotMemoryService.BotMemoryService;
            const sync = yield* BotMemorySyncService.BotMemorySyncService;
            yield* sync.start;
            yield* Deferred.await(firstAttempt);

            // Queue a dirty sync change while the initial 403 is in flight; rejection must drop it
            // instead of looping immediately into a duplicate 403 probe.
            yield* memory.notifySyncChange();
            yield* Deferred.await(inFlightDirtyScheduled);
            yield* Deferred.succeed(releaseFirstAttempt, undefined);

            // Advance past all transient retry delays (3s, 10s, 30s) and fire another automatic change
            // inside the 15-minute rejection cooldown: no extra HTTP requests or health errors.
            yield* TestClock.adjust("60 seconds");
            yield* memory.notifySyncChange();
            yield* TestClock.adjust("60 seconds");
            assert.strictEqual(requestUrls.length, 1);
            assert.strictEqual(
              requestUrls[0],
              "https://relay.example.test/api/ssh-bridge/bridge1234/peer/bot-memory/sync",
            );
            assert.deepStrictEqual(recordedErrors, []);

            // Advancing past the 15-minute cooldown allows automatic gossip to probe again.
            yield* TestClock.adjust("15 minutes");
            yield* memory.notifySyncChange();
            yield* Deferred.await(secondAttempt);

            // An explicit peer link event arriving while an old 403 is still in flight must NOT be
            // swallowed by that stale rejection: it immediately re-probes once the old call returns.
            yield* Queue.offer(linkEventQueue, peerEnvId);
            yield* Deferred.await(inFlightResetScheduled);
            yield* Deferred.succeed(releaseSecondAttempt, undefined);
            yield* Deferred.await(thirdAttempt);
            yield* Deferred.await(thirdOutcomeDone);
            assert.strictEqual(requestUrls.length, 3);

            // An explicit peer link event after a completed 403 also clears the rejection cooldown.
            yield* Queue.offer(linkEventQueue, peerEnvId);
            yield* Deferred.await(fourthAttempt);
            assert.strictEqual(requestUrls.length, 4);
          }),
        ).pipe(
          Effect.withTracer(tracer),
          Effect.ensuring(
            Effect.all([
              Deferred.succeed(releaseFirstAttempt, undefined),
              Deferred.succeed(releaseSecondAttempt, undefined),
            ]),
          ),
          Effect.provide(syncLayer),
        );
      }),
  );
});
