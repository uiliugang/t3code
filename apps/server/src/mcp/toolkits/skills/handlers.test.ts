import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AgentSnapshot,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  SkillId,
  type SkillTarget,
  type TagId,
  ThreadId,
  type ThreadToolOverrides,
  type ToolScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SkillHost from "../../../skills/SkillHost.ts";
import * as SkillManager from "../../../skills/SkillManager.ts";
import * as SkillPackages from "../../../skills/SkillPackages.ts";
import * as SkillProjectionRegistry from "../../../skills/SkillProjectionRegistry.ts";
import * as SkillSyncStore from "../../../skills/SkillSyncStore.ts";
import * as TagService from "../../../tags/TagService.ts";
import * as TagStore from "../../../tags/TagStore.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "../orchestrator/tools.ts";
import { SkillsRuntimeToolkit } from "./tools.ts";

const envId = EnvironmentId.make("env-local");
const remoteEnvId = EnvironmentId.make("env-remote");
const antigravityThreadId = ThreadId.make("thread:skills-ag");
const claudeThreadId = ThreadId.make("thread:skills-claude");
const codexThreadId = ThreadId.make("thread:skills-codex");
const deletedThreadId = ThreadId.make("thread:skills-deleted");
const missingThreadId = ThreadId.make("thread:skills-missing");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "skills-mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "skills-mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const agScope = (
  overrides?: Partial<McpInvocationContext.McpInvocationScope> & {
    readonly localExecutionAvailable?: boolean;
  },
): McpInvocationContext.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "provider:ag",
  thread: {
    threadId: antigravityThreadId,
    providerSessionId: "provider:ag",
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    ...(overrides?.localExecutionAvailable === undefined
      ? {}
      : { localExecutionAvailable: overrides.localExecutionAvailable }),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  ...overrides,
});

const claudeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "provider:claude",
  thread: {
    threadId: claudeThreadId,
    providerSessionId: "provider:claude",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const codexScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "provider:codex",
  thread: {
    threadId: codexThreadId,
    providerSessionId: "provider:codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const outsideClientScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "client:outside",
  thread: undefined,
  client: { sessionId: "outside-1", label: "Outside CLI", access: "read-only" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const linkedPeerFullAccessScope = (
  peerEnvironmentId?: EnvironmentId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: envId,
  requestNamespace: "client:peer-1",
  thread: undefined,
  client: {
    sessionId: "peer-1",
    label: "Linked Peer",
    access: "full-access",
    linked: true,
    ...(peerEnvironmentId === undefined ? {} : { peerEnvironmentId }),
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const makeSkillSource = Effect.fn("SkillsRuntimeTest.makeSkillSource")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  spec: {
    readonly dirName: string;
    readonly name: string;
    readonly description: string;
    readonly body?: string;
    readonly frontmatterExtra?: string;
    readonly extraFiles?: Readonly<Record<string, string>>;
  },
) {
  const dir = path.join(root, "sources", spec.dirName);
  yield* fs.makeDirectory(dir, { recursive: true });
  const frontmatter = [
    "---",
    `name: ${spec.name}`,
    `description: ${spec.description}`,
    ...(spec.frontmatterExtra ? [spec.frontmatterExtra] : []),
    "---",
  ].join("\n");
  yield* fs.writeFileString(
    path.join(dir, "SKILL.md"),
    `${frontmatter}\n${spec.body ?? `Instructions for ${spec.name}.\n`}`,
  );
  for (const [rel, content] of Object.entries(spec.extraFiles ?? {})) {
    const target = path.join(dir, rel);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, content);
  }
  return dir;
});

const makeHarness = Effect.fn("SkillsRuntimeTest.makeHarness")(function* (directory: string) {
  const path = yield* Path.Path;
  const targetDir = path.join(directory, "targets", "default");
  const scratchTagsRef = yield* Ref.make<ReadonlyArray<TagId>>([]);
  const disabledThreadSkillsRef = yield* Ref.make<Readonly<Record<string, boolean>>>({});
  const threadToolOverridesRef = yield* Ref.make<ThreadToolOverrides | undefined>(undefined);
  const threadAgentRef = yield* Ref.make<AgentSnapshot | undefined>(undefined);

  const baseEnvLayer = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(envId),
      getDescriptor: Effect.succeed({
        environmentId: envId,
        label: "Local Test",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
  );

  const threadMgmtLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) => {
      if (threadId === missingThreadId) return Effect.succeed(null);
      const shell = liveThreadShell(threadId);
      return Effect.succeed(
        threadId === deletedThreadId
          ? { ...shell, deletedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z") }
          : shell,
      );
    },
    getThreadRecords: (threadId: ThreadId) =>
      Effect.gen(function* () {
        if (threadId === missingThreadId) {
          return yield* Effect.die("Thread not found");
        }
        const scratchTags = yield* Ref.get(scratchTagsRef);
        const managedSkillIds = yield* Ref.get(disabledThreadSkillsRef);
        const extraOverrides = yield* Ref.get(threadToolOverridesRef);
        const agent = yield* Ref.get(threadAgentRef);
        const mergedOverrides: ThreadToolOverrides | undefined =
          Object.keys(managedSkillIds).length > 0 || extraOverrides !== undefined
            ? {
                ...extraOverrides,
                ...(Object.keys(managedSkillIds).length > 0
                  ? { managedSkillIds: { ...extraOverrides?.managedSkillIds, ...managedSkillIds } }
                  : {}),
              }
            : undefined;
        const shell = liveThreadShell(threadId);
        const projection = idleThreadProjection(shell);
        return {
          ...projection,
          thread: {
            ...projection.thread,
            projectId: ProjectId.make("project:skills-test"),
            ...(threadId === deletedThreadId
              ? { deletedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z") }
              : {}),
            ...(scratchTags.length > 0
              ? { scratchTags: { tagIds: scratchTags, source: "manual" as const } }
              : {}),
            ...(mergedOverrides !== undefined ? { toolOverrides: mergedOverrides } : {}),
            ...(agent !== undefined ? { agent } : {}),
          },
        };
      }),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const infraLayer = Layer.mergeAll(
    ServerSettings.ServerSettingsService.layerTest({
      ...DEFAULT_SERVER_SETTINGS,
      meituanIntegrationEnabled: false,
    }),
    SkillPackages.layer,
    SkillProjectionRegistry.layer,
    SkillSyncStore.layer,
    TagService.layer.pipe(Layer.provide(TagStore.layer)),
    threadMgmtLayer,
    Layer.succeed(SkillHost.SkillHost, {
      targets: Effect.succeed([
        { id: "default", label: "Default", directory: targetDir },
      ] satisfies ReadonlyArray<SkillTarget>),
      discovered: Effect.succeed([]),
      busy: Effect.succeed(false),
      refresh: () => Effect.void,
    }),
  ).pipe(
    Layer.provideMerge(baseEnvLayer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(directory, directory)),
  );

  const fullLayer = McpHttpServer.layerSkillsRuntimeToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(SkillManager.layer),
    Layer.provideMerge(infraLayer),
  );

  const ctx = yield* Layer.build(fullLayer);
  const config = Context.get(ctx, ServerConfig.ServerConfig);
  const manager = Context.get(ctx, SkillManager.SkillManager);
  const syncStore = Context.get(ctx, SkillSyncStore.SkillSyncStore);
  const tags = Context.get(ctx, TagService.TagService);
  const server = Context.get(ctx, McpServer.McpServer);

  const installSkill = Effect.fn("SkillsRuntimeTest.installSkill")(function* (sourceDir: string) {
    yield* manager.mutate({
      type: "install",
      sourceId: "local",
      locator: sourceDir,
      skill: "",
      targetIds: ["default"],
    });
    yield* manager.drain;
    const synced = yield* manager.listSyncedState;
    const def = synced.definitions.find(
      (entry) => entry.deleted.value === null && entry.meta.value.source.locator === sourceDir,
    );
    expect(def).toBeDefined();
    return def!.id;
  });

  const callTool = (
    name: "t3_skill_list" | "t3_skill_read",
    scope: McpInvocationContext.McpInvocationScope,
    args: Record<string, unknown> = {},
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.map((result) => {
        const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        return {
          isError: result.isError === true,
          rawText: text,
          json: JSON.parse(text) as unknown,
        };
      }),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );

  const settingsService = Context.get(ctx, ServerSettings.ServerSettingsService);
  return {
    stateDir: config.stateDir,
    manager,
    syncStore,
    tags,
    settingsService,
    server,
    callTool,
    installSkill,
    setScratchTags: (ids: ReadonlyArray<TagId>) => Ref.set(scratchTagsRef, ids),
    setThreadManagedOverrides: (overrides: Readonly<Record<string, boolean>>) =>
      Ref.set(disabledThreadSkillsRef, overrides),
    setThreadToolOverrides: (overrides: ThreadToolOverrides | undefined) =>
      Ref.set(threadToolOverridesRef, overrides),
    setThreadAgentSkills: (skills: ToolScope | undefined) =>
      Ref.set(
        threadAgentRef,
        skills === undefined
          ? undefined
          : {
              ref: {
                ownerEnvironmentId: envId,
                agentId: "agent-skills-test" as AgentSnapshot["ref"]["agentId"],
              },
              revision: "rev-1",
              name: "Scoped Agent",
              skills,
            },
      ),
  };
});

it.effect(
  "lists only eligible enabled MCP-fallback skills, omits disableModelInvocation, and recomputes live on scope/tag changes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-runtime-" });
      const harness = yield* makeHarness(dir);

      const dcimTag = yield* harness.tags.upsert({ name: "DCIM" });

      const generalDir = yield* makeSkillSource(fs, path, dir, {
        dirName: "general",
        name: "code-review",
        description: "Review TypeScript changes carefully",
        extraFiles: {
          "scripts/check.sh": "#!/bin/sh\necho ok\n",
          "references/style.md": "# Style Guide\nKeep functions concise.\n",
        },
      });
      const taggedDir = yield* makeSkillSource(fs, path, dir, {
        dirName: "tagged",
        name: "dcim-audit",
        description: "Audit DCIM rack allocations",
      });
      const manualDir = yield* makeSkillSource(fs, path, dir, {
        dirName: "manual",
        name: "deploy-prod",
        description: "Deploy directly to production",
        frontmatterExtra: "disable-model-invocation: true",
      });
      const remoteOnlyDir = yield* makeSkillSource(fs, path, dir, {
        dirName: "remote-only",
        name: "remote-secret",
        description: "Private remote machine skill",
      });

      const generalId = yield* harness.installSkill(generalDir);
      const taggedId = yield* harness.installSkill(taggedDir);
      const manualId = yield* harness.installSkill(manualDir);
      const remoteOnlyId = yield* harness.installSkill(remoteOnlyDir);

      // Scope dcim-audit to the DCIM tag.
      yield* harness.manager.updateSkillPolicyOrScope({
        skillId: taggedId,
        scope: {
          environments: { mode: "all" },
          tags: { mode: "selected", ids: [dcimTag.id] },
        },
      });
      // Restrict remote-secret to another environment's local-only propagation.
      const remoteDef = yield* harness.syncStore.getDefinition(remoteOnlyId);
      const clock = yield* harness.syncStore.advanceClock(envId);
      yield* harness.syncStore.upsertDefinitions([
        {
          ...remoteDef!,
          propagation: {
            value: { mode: "local-only", originEnvironmentId: remoteEnvId },
            clock,
          },
        },
      ]);

      // Thread without DCIM tag sees only code-review (not dcim-audit, not deploy-prod, not remote-secret).
      const initial = yield* harness.callTool("t3_skill_list", agScope());
      expect(initial.isError).toBe(false);
      expect(initial.json).toEqual({
        skills: [
          {
            skillId: generalId,
            name: "code-review",
            description: "Review TypeScript changes carefully",
            hasScripts: true,
            hasReferences: true,
          },
        ],
        totalMatched: 1,
        truncated: false,
      });

      // Adding DCIM tag to the live thread makes dcim-audit immediately visible on the next call.
      yield* harness.setScratchTags([dcimTag.id]);
      const withTag = yield* harness.callTool("t3_skill_list", agScope());
      expect(withTag.json).toMatchObject({
        skills: [
          { skillId: generalId, name: "code-review", hasScripts: true, hasReferences: true },
          { skillId: taggedId, name: "dcim-audit", hasScripts: false, hasReferences: false },
        ],
        totalMatched: 2,
        truncated: false,
      });

      // Query & limit filtering work deterministically.
      const queried = yield* harness.callTool("t3_skill_list", agScope(), { query: "DCIM" });
      expect(queried.json).toMatchObject({
        skills: [{ skillId: taggedId, name: "dcim-audit" }],
        totalMatched: 1,
        truncated: false,
      });
      const limited = yield* harness.callTool("t3_skill_list", agScope(), { limit: 1 });
      expect(limited.json).toMatchObject({
        skills: [{ skillId: generalId, name: "code-review" }],
        totalMatched: 2,
        truncated: true,
      });

      // Tightening thread override immediately hides the skill on the warm session.
      yield* harness.setThreadManagedOverrides({ [taggedId]: false });
      const afterDisable = yield* harness.callTool("t3_skill_list", agScope());
      expect(afterDisable.json).toMatchObject({
        skills: [{ skillId: generalId, name: "code-review" }],
        totalMatched: 1,
      });

      // Outside clients and linked peers (no scope.thread) must never see or call t3_skill_list / t3_skill_read.
      yield* harness.setThreadManagedOverrides({});
      for (const [label, externalScope] of [
        ["outside-client", outsideClientScope()],
        ["linked-peer-unbound", linkedPeerFullAccessScope()],
        ["linked-peer-bound", linkedPeerFullAccessScope(remoteEnvId)],
      ] as const) {
        const listExit = yield* Effect.exit(harness.callTool("t3_skill_list", externalScope));
        expect(Exit.isFailure(listExit), `${label}:list`).toBe(true);
        const readExit = yield* Effect.exit(
          harness.callTool("t3_skill_read", externalScope, { skill: "code-review" }),
        );
        expect(Exit.isFailure(readExit), `${label}:read`).toBe(true);
        const listEnabledWhen = Context.getOrUndefined(
          SkillsRuntimeToolkit.tools.t3_skill_list.annotations,
          McpSchema.EnabledWhen,
        );
        const readEnabledWhen = Context.getOrUndefined(
          SkillsRuntimeToolkit.tools.t3_skill_read.annotations,
          McpSchema.EnabledWhen,
        );
        expect(listEnabledWhen, `${label}:list-enabled-when`).toBeDefined();
        expect(readEnabledWhen, `${label}:read-enabled-when`).toBeDefined();
        const isEnabled = (predicate: typeof listEnabledWhen) =>
          Effect.sync(() => predicate!(mcpClient.initializePayload)).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, externalScope),
          );
        expect(yield* isEnabled(listEnabledWhen), `${label}:list-hidden`).toBe(false);
        expect(yield* isEnabled(readEnabledWhen), `${label}:read-hidden`).toBe(false);
      }

      // Native-projection providers (Claude & Codex) return empty list from t3_skill_list
      // and are rejected by t3_skill_read so single-delivery path invariants hold.
      for (const [label, nativeScope] of [
        ["claude", claudeScope()],
        ["codex", codexScope()],
      ] as const) {
        const nativeList = yield* harness.callTool("t3_skill_list", nativeScope);
        expect(nativeList.json, `${label}:list`).toEqual({
          skills: [],
          totalMatched: 0,
          truncated: false,
        });

        const nativeRead = yield* harness.callTool("t3_skill_read", nativeScope, {
          skill: "code-review",
        });
        expect(nativeRead.isError, `${label}:read`).toBe(true);
        expect(nativeRead.json, `${label}:read`).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("native projection"),
        });

        // Out-of-scope skills on native-projection sessions do not reveal native-delivery details.
        const nativeOosRead = yield* harness.callTool("t3_skill_read", nativeScope, {
          skill: "remote-secret",
        });
        expect(nativeOosRead.isError, `${label}:oos`).toBe(true);
        expect(nativeOosRead.json, `${label}:oos`).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("not available"),
        });
      }

      // Deleted or missing threads fail closed on both t3_skill_list and t3_skill_read.
      for (const unavailableId of [deletedThreadId, missingThreadId]) {
        const unavailableScope: McpInvocationContext.McpInvocationScope = {
          ...agScope(),
          thread: {
            threadId: unavailableId,
            providerSessionId: `provider:${unavailableId}`,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
          },
        };
        const unavailableList = yield* harness.callTool("t3_skill_list", unavailableScope);
        expect(unavailableList.isError, unavailableId).toBe(false);
        expect(unavailableList.json, unavailableId).toEqual({
          skills: [],
          totalMatched: 0,
          truncated: false,
        });
        const unavailableRead = yield* harness.callTool("t3_skill_read", unavailableScope, {
          skill: "code-review",
        });
        expect(unavailableRead.isError, unavailableId).toBe(true);
        expect(unavailableRead.json, unavailableId).toMatchObject({ code: "invalid_request" });
      }

      // Review Focus #5: disableModelInvocation skill is absent from list AND rejected by t3_skill_read.
      const manualRead = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: "deploy-prod",
      });
      expect(manualRead.isError).toBe(true);
      expect(manualRead.json).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("/deploy-prod"),
      });

      // Reading manual skill by skillId is also rejected.
      const manualReadById = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: manualId,
      });
      expect(manualReadById.isError).toBe(true);
      expect(manualReadById.json).toMatchObject({ code: "capability_denied" });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "t3_skill_read enforces scope isolation, path safety, remote skillDir hiding, and <= 8,000 byte pagination",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-read-" });
      const harness = yield* makeHarness(dir);

      const secretTag = yield* harness.tags.upsert({ name: "SecretOps" });

      const longBody = Array.from(
        { length: 220 },
        (_, i) =>
          `Line ${String(i + 1).padStart(3, "0")}: 技能执行步骤说明与校验规范 ${"x".repeat(45)}\n`,
      ).join("");
      const reviewDir = yield* makeSkillSource(fs, path, dir, {
        dirName: "review",
        name: "deep-review",
        description: "Detailed code review protocol",
        body: longBody,
        extraFiles: {
          "references/checklist.md": "# Checklist\n- Check error handling\n- Check tests\n",
        },
      });
      const secretDir = yield* makeSkillSource(fs, path, dir, {
        dirName: "secret",
        name: "secret-runbook",
        description: "Restricted operations",
        body: "TOP SECRET CONTENT\n",
      });

      const reviewId = yield* harness.installSkill(reviewDir);
      const secretId = yield* harness.installSkill(secretDir);
      yield* harness.manager.updateSkillPolicyOrScope({
        skillId: secretId,
        scope: {
          environments: { mode: "all" },
          tags: { mode: "selected", ids: [secretTag.id] },
        },
      });

      // Authorized read returns skillDir + localExecutionAvailable=true and stays strictly <= 8,000 bytes.
      const page1 = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: "deep-review",
      });
      expect(page1.isError).toBe(false);
      expect(Buffer.byteLength(page1.rawText, "utf8")).toBeLessThanOrEqual(8_000);
      const p1 = page1.json as {
        skillId: string;
        name: string;
        file: string;
        skillDir: string | null;
        localExecutionAvailable: boolean;
        content: string;
        startLine: number;
        truncated: boolean;
        nextStartLine: number | null;
        files: ReadonlyArray<string>;
      };
      expect(p1.skillId).toBe(reviewId);
      expect(p1.name).toBe("deep-review");
      expect(p1.file).toBe("SKILL.md");
      expect(p1.localExecutionAvailable).toBe(true);
      expect(p1.skillDir).toContain(reviewId);
      expect(p1.truncated).toBe(true);
      expect(p1.nextStartLine).toBeGreaterThan(1);
      expect(p1.files).toEqual(expect.arrayContaining(["SKILL.md", "references/checklist.md"]));

      // Paging with nextStartLine continues cleanly and stays <= 8,000 bytes.
      const page2 = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: reviewId,
        startLine: p1.nextStartLine!,
        maxLines: 10,
      });
      expect(page2.isError).toBe(false);
      expect(Buffer.byteLength(page2.rawText, "utf8")).toBeLessThanOrEqual(8_000);
      const p2 = page2.json as typeof p1;
      expect(p2.startLine).toBe(p1.nextStartLine);
      expect(p2.content).not.toBe(p1.content);
      expect(p2.truncated).toBe(true);
      expect(p2.nextStartLine).toBe(p1.nextStartLine! + 10);

      // Reading a nested reference file works.
      const refRead = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: "deep-review",
        file: "references/checklist.md",
      });
      expect(refRead.isError).toBe(false);
      expect((refRead.json as typeof p1).content).toContain("Check error handling");

      // Path traversal and reserved metadata/tooling files (including uppercase macOS variants) are strictly rejected.
      for (const forbidden of [
        "../escape.md",
        ".t3-release.json",
        ".T3-RELEASE.JSON",
        ".GIT/config",
        ".DS_STORE",
        "/etc/passwd",
      ]) {
        const denied = yield* harness.callTool("t3_skill_read", agScope(), {
          skill: "deep-review",
          file: forbidden,
        });
        expect(denied.isError, forbidden).toBe(true);
        expect(denied.json).toMatchObject({ code: "invalid_request" });
      }

      // Out-of-scope tag skill is rejected without leaking content.
      const oos = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: "secret-runbook",
      });
      expect(oos.isError).toBe(true);
      expect(oos.rawText).not.toContain("TOP SECRET");
      expect(oos.json).toMatchObject({ code: "invalid_request" });

      // Remote ACP session (no shared local disk) gets localExecutionAvailable=false and skillDir=null.
      const remoteAcp = yield* harness.callTool(
        "t3_skill_read",
        agScope({ localExecutionAvailable: false }),
        { skill: "deep-review", file: "references/checklist.md" },
      );
      expect(remoteAcp.isError).toBe(false);
      expect(remoteAcp.json).toMatchObject({
        localExecutionAvailable: false,
        skillDir: null,
        content: expect.stringContaining("Check error handling"),
      });

      // Non-loopback HTTP origin also hides skillDir.
      const remoteOrigin = yield* harness.callTool(
        "t3_skill_read",
        agScope({ origin: "https://tunnel.example.com" }),
        { skill: "deep-review", file: "references/checklist.md" },
      );
      expect(remoteOrigin.isError).toBe(false);
      expect(remoteOrigin.json).toMatchObject({
        localExecutionAvailable: false,
        skillDir: null,
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "t3_skill_read does not emit a past-EOF nextStartLine on the 8,001-8,004 byte budget boundary",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-boundary-" });
      const harness = yield* makeHarness(dir);

      const boundaryDir = yield* makeSkillSource(fs, path, dir, {
        dirName: "boundary",
        name: "boundary-skill",
        description: "Exact 8002-byte boundary test",
        extraFiles: {
          "references/boundary.txt": "placeholder\n",
        },
      });
      const skillId = yield* harness.installSkill(boundaryDir);

      // Measure exact JSON wrapper overhead with the real skillId and 64-char digest skillDir.
      const probe = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: skillId,
        file: "references/boundary.txt",
      });
      expect(probe.isError).toBe(false);
      const probeJson = probe.json as {
        skillId: string;
        name: string;
        file: string;
        skillDir: string;
        localExecutionAvailable: boolean;
        files: ReadonlyArray<string>;
      };
      const emptyPayloadBytes = Buffer.byteLength(
        JSON.stringify({
          skillId: probeJson.skillId,
          name: probeJson.name,
          file: probeJson.file,
          skillDir: probeJson.skillDir,
          localExecutionAvailable: probeJson.localExecutionAvailable,
          content: "",
          startLine: 1,
          truncated: false,
          nextStartLine: null,
          files: probeJson.files,
        }),
        "utf8",
      );
      // Craft a 10-line file whose un-truncated response would be exactly 8,002 UTF-8 bytes.
      const targetJsonContentBytes = 8_002 - emptyPayloadBytes;
      const lineBodyLen = Math.floor((targetJsonContentBytes - 24) / 9) - 2;
      const lastLineLen = targetJsonContentBytes - 9 * (lineBodyLen + 2);
      const exactContent = `${`${"a".repeat(lineBodyLen)}\n`.repeat(9)}${"b".repeat(lastLineLen)}`;
      const fullPayloadBytes = Buffer.byteLength(
        JSON.stringify({
          skillId: probeJson.skillId,
          name: probeJson.name,
          file: probeJson.file,
          skillDir: probeJson.skillDir,
          localExecutionAvailable: probeJson.localExecutionAvailable,
          content: exactContent,
          startLine: 1,
          truncated: false,
          nextStartLine: null,
          files: probeJson.files,
        }),
        "utf8",
      );
      expect(fullPayloadBytes).toBe(8_002);

      const snap = yield* harness.manager.snapshot;
      const activeDigest = snap.skills.find((s) => s.name === "boundary-skill")!.activeDigest!;
      yield* harness.manager.edit({
        type: "edit",
        id: snap.skills.find((s) => s.name === "boundary-skill")!.id,
        digest: activeDigest,
        file: "references/boundary.txt",
        content: exactContent,
      });

      const firstPage = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: skillId,
        file: "references/boundary.txt",
      });
      expect(firstPage.isError).toBe(false);
      expect(Buffer.byteLength(firstPage.rawText, "utf8")).toBeLessThanOrEqual(8_000);
      const firstBody = firstPage.json as {
        content: string;
        truncated: boolean;
        nextStartLine: number | null;
      };
      expect(firstBody.truncated).toBe(true);
      expect(firstBody.nextStartLine).toBe(10);

      const secondPage = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: skillId,
        file: "references/boundary.txt",
        startLine: firstBody.nextStartLine!,
      });
      expect(secondPage.isError).toBe(false);
      const secondBody = secondPage.json as {
        content: string;
        truncated: boolean;
        nextStartLine: number | null;
      };
      expect(secondBody.truncated).toBe(false);
      expect(secondBody.nextStartLine).toBeNull();
      expect(secondBody.content).toBe("b".repeat(lastLineLen));
      expect(firstBody.content + secondBody.content).toBe(exactContent);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("t3_skill_list stays strictly <= 8,000 UTF-8 bytes when many skills match", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-budget-" });
    const harness = yield* makeHarness(dir);

    const seedTime = IsoDateTime.make("2026-01-01T00:00:00.000Z");
    for (let i = 0; i < 60; i += 1) {
      const id = SkillId.make(`skill-bulk-${String(i).padStart(2, "0")}`);
      const digest = `digest${String(i).padStart(2, "0")}`;
      const versionDir = path.join(harness.stateDir, "skills", "versions", id, digest);
      yield* fs.makeDirectory(versionDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(versionDir, "SKILL.md"),
        `---\nname: bulk-skill-${String(i).padStart(2, "0")}\ndescription: ${"中文多字节描述内容测试边界 ".repeat(8)}\n---\nBody ${i}\n`,
      );
      const clock = yield* harness.syncStore.advanceClock(envId);
      yield* harness.syncStore.upsertDefinitions([
        {
          id,
          createdAt: seedTime,
          createdByEnvironmentId: envId,
          meta: {
            value: {
              name: `bulk-skill-${String(i).padStart(2, "0")}`,
              description: "中文多字节描述内容测试边界 ".repeat(8),
              source: { kind: "local", sourceId: "local", locator: versionDir, requestedSkill: "" },
              policy: "manual",
            },
            clock,
          },
          desiredRelease: {
            value: { digest, changeKind: "manual", updatedByEnvironmentId: envId },
            clock,
          },
          propagation: { value: { mode: "local-only", originEnvironmentId: envId }, clock },
          scope: { value: { environments: { mode: "all" }, tags: { mode: "all" } }, clock },
          deleted: { value: null, clock },
        },
      ]);
      yield* harness.syncStore.saveInstallation({
        skillId: id,
        environmentId: envId,
        installedDigest: digest,
        actualDigest: digest,
        availableUpstreamDigest: null,
        status: "installed",
        failureReason: null,
        failureDetail: null,
        localVersions: [digest],
        cliExports: [],
        lastSyncedAt: seedTime,
      });
    }

    const res = yield* harness.callTool("t3_skill_list", agScope());
    expect(res.isError).toBe(false);
    expect(Buffer.byteLength(res.rawText, "utf8")).toBeLessThanOrEqual(8_000);
    const body = res.json as {
      skills: ReadonlyArray<unknown>;
      totalMatched: number;
      truncated: boolean;
    };
    expect(body.totalMatched).toBe(60);
    expect(body.truncated).toBe(true);
    expect(body.skills.length).toBeGreaterThan(0);
    expect(body.skills.length).toBeLessThan(60);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "tool_search discovers t3_skill_list and t3_skill_read for both 'skill' and 'skills' queries",
  () =>
    Effect.gen(function* () {
      const searchable = [
        ...Object.values(SkillsRuntimeToolkit.tools),
        ...Object.values(OrchestratorToolkit.tools),
      ].map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: advertisedJsonSchema(tool),
      }));
      const exposure = McpToolExposure.make(
        () => searchable,
        () => Effect.void,
      );

      for (const query of ["skill", "skills", "t3_skill_read", "t3_skill_list"]) {
        const deferred = yield* exposure.search("sess-1", query, { mode: "deferred" });
        const deferredNames = deferred.tools.map((tool) => tool.name);
        if (query === "t3_skill_read") {
          expect(deferredNames).toContain("t3_skill_read");
        } else if (query === "t3_skill_list") {
          expect(deferredNames).toContain("t3_skill_list");
        } else {
          expect(deferredNames, `deferred:${query}`).toEqual(
            expect.arrayContaining(["t3_skill_list", "t3_skill_read"]),
          );
        }

        const proxy = yield* exposure.search("sess-2", query, { mode: "deferred-proxy" });
        const proxyNames = proxy.tools.map((tool) => tool.name);
        if (query === "t3_skill_read") {
          expect(proxyNames).toContain("t3_skill_read");
          expect(proxy.tools.find((t) => t.name === "t3_skill_read")?.inputSchema).toBeDefined();
        } else if (query === "t3_skill_list") {
          expect(proxyNames).toContain("t3_skill_list");
          expect(proxy.tools.find((t) => t.name === "t3_skill_list")?.inputSchema).toBeDefined();
        } else {
          expect(proxyNames, `deferred-proxy:${query}`).toEqual(
            expect.arrayContaining(["t3_skill_list", "t3_skill_read"]),
          );
        }
      }
    }),
);

it.effect("enforces runtime input bounds and trimming on t3_skill_list and t3_skill_read", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-validation-" });
    const harness = yield* makeHarness(dir);

    const skillDir = yield* makeSkillSource(fs, path, dir, {
      dirName: "valid",
      name: "code-review",
      description: "Review TypeScript changes carefully",
      extraFiles: {
        "references/style.md": "# Style\nKeep it small.\n",
      },
    });
    yield* harness.installSkill(skillDir);

    // Valid boundaries and trimmed inputs succeed.
    const maxQuery = yield* harness.callTool("t3_skill_list", agScope(), {
      query: "a".repeat(200),
      limit: 100,
    });
    expect(maxQuery.isError).toBe(false);

    const trimmedRead = yield* harness.callTool("t3_skill_read", agScope(), {
      skill: "  code-review  ",
      file: "  references/style.md  ",
      startLine: 1,
      maxLines: 2000,
    });
    expect(trimmedRead.isError).toBe(false);
    expect(trimmedRead.json).toMatchObject({
      name: "code-review",
      file: "references/style.md",
      content: "# Style\nKeep it small.\n",
    });

    // Out-of-bounds t3_skill_list inputs return invalid_request.
    for (const [label, args] of [
      ["query>200", { query: "a".repeat(201) }],
      ["limit=0", { limit: 0 }],
      ["limit=-1", { limit: -1 }],
      ["limit=101", { limit: 101 }],
    ] as const) {
      const res = yield* harness.callTool("t3_skill_list", agScope(), args);
      expect(res.isError, label).toBe(true);
      expect(res.json, label).toMatchObject({ code: "invalid_request" });
    }

    // Blank/out-of-bounds t3_skill_read inputs return invalid_request.
    for (const [label, args] of [
      ["skill empty", { skill: "" }],
      ["skill blank", { skill: "   " }],
      ["file empty", { skill: "code-review", file: "" }],
      ["file blank", { skill: "code-review", file: " \t\n " }],
      ["startLine=0", { skill: "code-review", startLine: 0 }],
      ["startLine=-2", { skill: "code-review", startLine: -2 }],
      ["maxLines=0", { skill: "code-review", maxLines: 0 }],
      ["maxLines=-1", { skill: "code-review", maxLines: -1 }],
      ["maxLines=2001", { skill: "code-review", maxLines: 2001 }],
    ] as const) {
      const res = yield* harness.callTool("t3_skill_read", agScope(), args);
      expect(res.isError, label).toBe(true);
      expect(res.json, label).toMatchObject({ code: "invalid_request" });
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "enforces thread.agent.skills allowlist and prevents toolOverrides from bypassing project/env disables",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-agent-scope-" });
      const harness = yield* makeHarness(root);
      const skillDir = yield* makeSkillSource(fs, path, root, {
        dirName: "alpha-skill",
        name: "alpha-skill",
        description: "Alpha managed skill",
      });
      const alphaId = yield* harness.installSkill(skillDir);

      // Empty allowlist denies all managed skills in both list and read.
      yield* harness.setThreadAgentSkills({ mode: "allowlist", include: [] });
      const emptyList = yield* harness.callTool("t3_skill_list", agScope());
      expect(emptyList.isError).toBe(false);
      expect(emptyList.json).toEqual({ skills: [], totalMatched: 0, truncated: false });

      const deniedRead = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: "alpha-skill",
      });
      expect(deniedRead.isError).toBe(true);
      expect(deniedRead.json).toMatchObject({ code: "invalid_request" });

      // Non-empty allowlist allows alpha-skill when permitted by project/env.
      yield* harness.setThreadAgentSkills({ mode: "allowlist", include: ["alpha-skill"] });
      const allowedList = yield* harness.callTool("t3_skill_list", agScope());
      expect(allowedList.isError).toBe(false);
      expect(allowedList.json).toMatchObject({ totalMatched: 1 });

      // Project disable cannot be bypassed by thread.toolOverrides when agent.skills is set.
      yield* harness.settingsService.updateSettings({
        projectSettingsOverrides: {
          [ProjectId.make("project:skills-test")]: {
            disabledManagedSkillIds: { [alphaId]: true },
          },
        },
      });
      yield* harness.setThreadToolOverrides({
        managedSkillIds: { [alphaId]: true },
        skills: { "alpha-skill": true },
      });
      const lockedList = yield* harness.callTool("t3_skill_list", agScope());
      expect(lockedList.isError).toBe(false);
      expect(lockedList.json).toEqual({ skills: [], totalMatched: 0, truncated: false });

      const lockedRead = yield* harness.callTool("t3_skill_read", agScope(), {
        skill: "alpha-skill",
      });
      expect(lockedRead.isError).toBe(true);
      expect(lockedRead.json).toMatchObject({ code: "invalid_request" });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
