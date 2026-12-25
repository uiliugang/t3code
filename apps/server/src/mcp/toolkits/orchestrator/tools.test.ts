import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  ProviderInstanceId,
  SkillId,
  type SkillJob,
  type SkillTarget,
  type TagId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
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
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import * as OrchestratorHandlers from "./handlers.ts";
import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("validates agent view and edit parameters", () => {
  const inspect = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.inspect_skill.parametersSchema,
  );
  expect(Exit.isSuccess(inspect({ inspection: { type: "view", id: "review" } }))).toBe(true);
  expect(Exit.isSuccess(inspect({ inspection: { type: "view", path: "/tmp/skill" } }))).toBe(true);
  expect(Exit.isFailure(inspect({ inspection: { type: "view" } }))).toBe(true);
  expect(
    Exit.isFailure(inspect({ inspection: { type: "view", id: "review", path: "/tmp/skill" } })),
  ).toBe(true);
  expect(
    Exit.isSuccess(
      inspect({
        inspection: { type: "view", id: "review", file: "SKILL.md", startLine: 2, maxLines: 20 },
      }),
    ),
  ).toBe(true);
  expect(
    Exit.isFailure(inspect({ inspection: { type: "view", id: "review", startLine: 0 } })),
  ).toBe(true);
  expect(
    Exit.isFailure(inspect({ inspection: { type: "view", id: "review", maxLines: 2001 } })),
  ).toBe(true);

  const manage = Schema.decodeUnknownExit(OrchestratorToolkit.tools.manage_skills.parametersSchema);
  const edit = { type: "edit", id: "review", digest: "digest", content: "text" };
  expect(Exit.isSuccess(manage({ operation: edit }))).toBe(true);
  expect(Exit.isSuccess(manage({ operation: { ...edit, file: "notes.txt" } }))).toBe(true);
  expect(
    Exit.isSuccess(
      manage({
        operation: {
          type: "edit",
          id: "review",
          digest: "digest",
          oldText: "a",
          newText: "b",
          replaceAll: true,
        },
      }),
    ),
  ).toBe(true);
  for (const operation of [
    { ...edit, oldText: "a" },
    { ...edit, oldText: "a", newText: "b" },
    { ...edit, replaceAll: true },
    { type: "edit", id: "review", digest: "digest", delete: true, file: "SKILL.md" },
    { type: "edit", id: "review", digest: "digest", delete: true },
    { type: "edit", id: "review", digest: "digest", delete: true, file: "" },
    { type: "edit", id: "review", digest: "digest", oldText: "", newText: "b" },
    {
      type: "edit",
      id: "review",
      digest: "digest",
      oldText: "x".repeat(256 * 1024 + 1),
      newText: "b",
    },
    {
      type: "edit",
      id: "review",
      digest: "digest",
      oldText: "a",
      newText: "x".repeat(256 * 1024 + 1),
    },
    {
      type: "copy",
      name: "internal",
      directory: "/tmp/skills",
      digest: "digest",
      workKey: "work",
    },
  ])
    expect(Exit.isFailure(manage({ operation })), JSON.stringify(operation)).toBe(true);
  expect(
    Exit.isFailure(
      manage({ operation: { type: "batch", operations: [edit, { ...edit, file: "notes.txt" }] } }),
    ),
  ).toBe(true);
  expect(
    Exit.isFailure(
      manage({
        operation: {
          type: "batch",
          operations: [
            { type: "copy", name: "internal", directory: "/tmp", digest: "d", workKey: "w" },
          ],
        },
      }),
    ),
  ).toBe(true);
  expect(
    Exit.isSuccess(
      manage({
        operation: {
          type: "source.save",
          source: {
            id: "local",
            label: "Local",
            kind: "local",
            enabled: true,
            executable: "",
            registry: "",
          },
        },
      }),
    ),
  ).toBe(true);
});

const fullAccessThreadId = ThreadId.make("thread:mcp-skills-full");
const supervisedThreadId = ThreadId.make("thread:mcp-skills-supervised");
const shells = new Map([
  [fullAccessThreadId, liveThreadShell(fullAccessThreadId)],
  [supervisedThreadId, liveThreadShell(supervisedThreadId, { runtimeMode: "approval-required" })],
]);
const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const clientCaller = (
  access: "read-only" | "approval-required" | "auto" | "full-access",
  linked?: boolean,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access, linked },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

type SkillManagerService = (typeof SkillManager.SkillManager)["Service"];

const handlerLayer = (manager: SkillManagerService) =>
  McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(SkillManager.SkillManager, manager),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
        }),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ThreadHandoff.ThreadHandoff)({}),
        Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
      ),
    ),
  );

type ServerLayer = ReturnType<typeof handlerLayer>;

const call = (
  layer: ServerLayer,
  tool: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name: tool, arguments: args })),
    Effect.flatMap(({ content }) =>
      Effect.sync(() => content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map((text) => JSON.parse(text) as unknown),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
    Effect.provide(layer),
  );

const failureCode = (outcome: unknown) =>
  typeof outcome === "object" && outcome !== null && "code" in outcome
    ? (outcome as { code: string }).code
    : undefined;

const skillHarness = (fs: FileSystem.FileSystem, directory: string, source: string) => {
  const target = `${directory}/agent/skills`;
  const busy = Ref.make(false);
  const refreshed = Ref.make<ReadonlyArray<SkillTarget>>([]);
  return Effect.gen(function* () {
    const busyRef = yield* busy;
    const refreshedRef = yield* refreshed;
    const dependencies = yield* Layer.build(
      Layer.mergeAll(
        ServerSettings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: true }),
        SkillPackages.layer,
        SkillProjectionRegistry.layer,
        SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
        Layer.succeed(SkillHost.SkillHost, {
          targets: Effect.succeed([
            { id: "fixture", label: "Fixture", directory: target },
          ] satisfies ReadonlyArray<SkillTarget>),
          discovered: Effect.succeed([]),
          busy: Ref.get(busyRef),
          refresh: (bindings) => Ref.set(refreshedRef, bindings),
        }),
      ).pipe(Layer.provideMerge(ServerConfig.layerTest(directory, directory))),
    );
    const manager = Context.get(
      yield* Layer.build(
        SkillManager.layer.pipe(Layer.provide(Layer.succeedContext(dependencies))),
      ),
      SkillManager.SkillManager,
    );
    yield* manager.mutate({
      type: "install",
      sourceId: "local",
      locator: source,
      skill: "",
      targetIds: ["fixture"],
    });
    yield* manager.drain;
    return { manager, target, refreshed: refreshedRef, busy: busyRef };
  });
};

it.effect("reads and edits a managed skill end to end through MCP", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-mcp-" });
    const source = `${directory}/source`;
    yield* fs.makeDirectory(source, { recursive: true });
    yield* fs.writeFileString(
      `${source}/SKILL.md`,
      `---\nname: review\ndescription: Review a change\n---\n${Array.from(
        { length: 6 },
        (_, index) => `line-${index + 1}\n`,
      ).join("")}`,
    );
    const { manager, target, refreshed } = yield* skillHarness(fs, directory, source);
    const layer = handlerLayer(manager);
    const fullAccess = threadCaller(fullAccessThreadId);

    const listed = (yield* call(layer, "list_managed_skills", fullAccess)) as {
      skills: ReadonlyArray<{ id: string; activeDigest: string }>;
    };
    expect(listed.skills).toHaveLength(1);
    const { id, activeDigest } = listed.skills[0]!;

    const paged = (yield* call(layer, "inspect_skill", fullAccess, {
      inspection: { type: "view", id, file: "SKILL.md", startLine: 5, maxLines: 2 },
    })) as { files: ReadonlyArray<{ path: string; after: string }>; truncated: boolean };
    expect(paged.files.find((file) => file.path === "SKILL.md")?.after).toBe("line-1\nline-2\n");
    expect(paged.truncated).toBe(true);

    const first = (yield* call(layer, "manage_skills", fullAccess, {
      operation: {
        type: "edit",
        id,
        digest: activeDigest,
        content: "---\nname: review\ndescription: First edit\n---\nfirst\n",
      },
    })) as { queued: boolean; digest: string };
    expect(first.queued).toBe(false);
    expect(first.digest).not.toBe(activeDigest);
    expect(yield* fs.readFileString(`${target}/review/SKILL.md`)).toContain("first");

    const second = (yield* call(layer, "manage_skills", fullAccess, {
      operation: { type: "edit", id, digest: first.digest, oldText: "first", newText: "second" },
    })) as { queued: boolean; digest: string };
    expect(second.queued).toBe(false);
    expect(second.digest).not.toBe(first.digest);

    const viewed = (yield* call(layer, "inspect_skill", fullAccess, {
      inspection: { type: "view", id },
    })) as { files: ReadonlyArray<{ path: string; after: string }> };
    expect(viewed.files.find((file) => file.path === "SKILL.md")?.after).toContain("second");
    expect((yield* Ref.get(refreshed)).map((entry) => entry.id)).toContain("fixture");

    // A discovered, unmanaged package is readable by path without touching managed state.
    const unmanaged = `${directory}/unmanaged`;
    yield* fs.makeDirectory(unmanaged, { recursive: true });
    yield* fs.writeFileString(
      `${unmanaged}/SKILL.md`,
      "---\nname: external\ndescription: External skill\n---\nPreview only\n",
    );
    const preview = (yield* call(layer, "inspect_skill", fullAccess, {
      inspection: { type: "view", path: `${unmanaged}/SKILL.md` },
    })) as { name: string; files: ReadonlyArray<{ path: string; after: string }> };
    expect(preview.name).toBe("external");
    expect(preview.files.find((file) => file.path === "SKILL.md")?.after).toContain("Preview only");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("denies skill tools to callers without full access", () =>
  Effect.gen(function* () {
    const manager = Context.get(
      yield* Layer.build(Layer.mock(SkillManager.SkillManager)({})),
      SkillManager.SkillManager,
    );
    const layer = handlerLayer(manager);
    const cases = [
      threadCaller(supervisedThreadId),
      clientCaller("read-only"),
      clientCaller("approval-required", true),
      clientCaller("auto", true),
    ];
    for (const scope of cases) {
      const inspected = yield* call(layer, "inspect_skill", scope, {
        inspection: { type: "view", path: "/tmp/skill" },
      });
      expect(failureCode(inspected)).toBe("capability_denied");
      const managed = yield* call(layer, "manage_skills", scope, {
        operation: { type: "refresh" },
      });
      expect(failureCode(managed)).toBe("capability_denied");
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("returns edit diagnostics for stale digests and missing replacement text", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-mcp-errors-" });
    const source = `${directory}/source`;
    yield* fs.makeDirectory(source, { recursive: true });
    yield* fs.writeFileString(
      `${source}/SKILL.md`,
      "---\nname: review\ndescription: Review a change\n---\nReview it.\n",
    );
    const { manager } = yield* skillHarness(fs, directory, source);
    const layer = handlerLayer(manager);
    const fullAccess = threadCaller(fullAccessThreadId);
    const listed = (yield* call(layer, "list_managed_skills", fullAccess)) as {
      skills: ReadonlyArray<{ id: string; activeDigest: string }>;
    };
    const { id, activeDigest } = listed.skills[0]!;

    const stale = yield* call(layer, "manage_skills", fullAccess, {
      operation: { type: "edit", id, digest: "0".repeat(64), content: "x" },
    });
    expect(failureCode(stale)).toBe("orchestration_error");
    expect(JSON.stringify(stale)).toContain("Expected digest");

    const missing = yield* call(layer, "manage_skills", fullAccess, {
      operation: { type: "edit", id, digest: activeDigest, oldText: "absent", newText: "x" },
    });
    expect(failureCode(missing)).toBe("orchestration_error");
    expect(JSON.stringify(missing)).toContain("was not found");
    expect(yield* fs.readFileString(`${directory}/agent/skills/review/SKILL.md`)).toContain(
      "Review it.",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "blocks management MCP bypasses across propagation, thread hard scope gates, internal version paths, tag-scoped exports, and propagation relaxation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-bypass-" });
      const localEnv = EnvironmentId.make("env-local");
      const foreignEnv = EnvironmentId.make("env-foreign");
      const targetDir = path.join(directory, "agent", "skills");
      const threadTagsRef = yield* Ref.make<ReadonlyArray<TagId>>([]);

      const writeSource = Effect.fnUntraced(function* (
        dirName: string,
        name: string,
        body: string,
      ) {
        const src = path.join(directory, "src", dirName);
        yield* fs.makeDirectory(src, { recursive: true });
        yield* fs.writeFileString(
          path.join(src, "SKILL.md"),
          `---\nname: ${name}\ndescription: Description for ${name}\n---\n${body}\n`,
        );
        return src;
      });

      const allowedSrc = yield* writeSource("allowed", "allowed-skill", "Public instructions.");
      const taggedSrc = yield* writeSource("tagged", "dcim-only", "DCIM restricted content.");
      const foreignSrc = yield* writeSource("foreign", "foreign-private", "FOREIGN SECRET BODY.");
      const envOosSrc = yield* writeSource("env-oos", "other-env-only", "OTHER ENV BODY.");

      const layerEnv = Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(localEnv),
          getDescriptor: Effect.succeed({
            environmentId: localEnv,
            label: "Local",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
      );

      const layerThreads = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
        getThreadRecords: (threadId: ThreadId) =>
          Effect.gen(function* () {
            const shell = shells.get(threadId) ?? liveThreadShell(threadId);
            const projection = idleThreadProjection(shell);
            const tagIds = yield* Ref.get(threadTagsRef);
            return {
              ...projection,
              thread: {
                ...projection.thread,
                ...(tagIds.length > 0
                  ? { scratchTags: { tagIds, source: "manual" as const } }
                  : {}),
              },
            };
          }),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

      const baseDeps = Layer.mergeAll(
        ServerSettings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: false }),
        SkillPackages.layer,
        SkillProjectionRegistry.layer,
        SkillSyncStore.layer,
        TagService.layer.pipe(Layer.provide(TagStore.layer)),
        layerThreads,
        Layer.succeed(
          OrchestratorMcpService.OrchestratorMcpService,
          {} as unknown as OrchestratorMcpService.OrchestratorMcpService["Service"],
        ),
        Layer.succeed(
          PeerForwarding.PeerForwarding,
          {} as unknown as PeerForwarding.PeerForwarding["Service"],
        ),
        Layer.succeed(
          PeerLinkRequests.PeerLinkRequests,
          {} as unknown as PeerLinkRequests.PeerLinkRequests["Service"],
        ),
        Layer.succeed(PeerLinks.PeerLinks, {} as unknown as PeerLinks.PeerLinks["Service"]),
        Layer.succeed(
          RemoteDelegation.RemoteDelegation,
          {} as unknown as RemoteDelegation.RemoteDelegation["Service"],
        ),
        Layer.succeed(
          ThreadHandoff.ThreadHandoff,
          {} as unknown as ThreadHandoff.ThreadHandoff["Service"],
        ),
        Layer.succeed(
          ThreadMetadataMcpService.ThreadMetadataMcpService,
          {} as unknown as ThreadMetadataMcpService.ThreadMetadataMcpService["Service"],
        ),
        Layer.succeed(SkillHost.SkillHost, {
          targets: Effect.succeed([
            { id: "fixture", label: "Fixture", directory: targetDir },
          ] satisfies ReadonlyArray<SkillTarget>),
          discovered: Effect.succeed([]),
          busy: Effect.succeed(false),
          refresh: () => Effect.void,
        }),
      ).pipe(
        Layer.provideMerge(layerEnv),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(directory, directory)),
      );

      const mcpLayer = McpHttpServer.toolkitRegistration(
        OrchestratorToolkit,
        OrchestratorHandlers.layer,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(SkillManager.layer),
        Layer.provideMerge(baseDeps),
      );

      const built = yield* Layer.build(mcpLayer);
      const config = Context.get(built, ServerConfig.ServerConfig);
      const manager = Context.get(built, SkillManager.SkillManager);
      const syncStore = Context.get(built, SkillSyncStore.SkillSyncStore);
      const tags = Context.get(built, TagService.TagService);
      const server = Context.get(built, McpServer.McpServer);

      const dcimTag = yield* tags.upsert({ name: "DCIM" });

      const install = Effect.fnUntraced(function* (locator: string) {
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator,
          skill: "",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        const snap = yield* manager.snapshot;
        return snap.skills.find((entry) => entry.locator === locator)!;
      });

      const allowedSkill = yield* install(allowedSrc);
      const taggedSkill = yield* install(taggedSrc);
      const foreignSkill = yield* install(foreignSrc);
      const envOosSkill = yield* install(envOosSrc);

      const taggedId = SkillSyncStore.legacySkillIdToSkillId(taggedSkill.id);
      const foreignId = SkillSyncStore.legacySkillIdToSkillId(foreignSkill.id);
      const envOosId = SkillSyncStore.legacySkillIdToSkillId(envOosSkill.id);

      // Scope dcim-only to the DCIM tag.
      yield* manager.updateSkillPolicyOrScope({
        skillId: taggedId,
        scope: { environments: { mode: "all" }, tags: { mode: "selected", ids: [dcimTag.id] } },
      });
      // Restrict other-env-only to foreignEnv via environment scope.
      yield* manager.updateSkillPolicyOrScope({
        skillId: envOosId,
        scope: { environments: { mode: "selected", ids: [foreignEnv] }, tags: { mode: "all" } },
      });
      // Restrict foreign-private via propagation policy local-only to foreignEnv.
      const foreignDef = yield* syncStore.getDefinition(foreignId);
      const clock = yield* syncStore.advanceClock(localEnv);
      yield* syncStore.upsertDefinitions([
        {
          ...foreignDef!,
          propagation: { value: { mode: "local-only", originEnvironmentId: foreignEnv }, clock },
        },
      ]);

      const invoke = (
        tool: string,
        scope: McpInvocationContext.McpInvocationScope,
        args: Record<string, unknown> = {},
      ) =>
        server.callTool({ name: tool, arguments: args }).pipe(
          Effect.map((result) => ({
            isError: result.isError === true,
            text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
          })),
          Effect.map(({ isError, text }) => {
            let json: unknown = null;
            try {
              json = JSON.parse(text) as unknown;
            } catch {
              json = null;
            }
            return { isError, text, json };
          }),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );

      const fullAccess = { ...threadCaller(fullAccessThreadId), environmentId: localEnv };
      const fullAccessClient = { ...clientCaller("full-access"), environmentId: localEnv };

      // 1. list_managed_skills hides propagation-denied, env-out-of-scope, and tag-out-of-scope skills.
      const listed = yield* invoke("list_managed_skills", fullAccess);
      expect(listed.isError).toBe(false);
      expect(
        (listed.json as { skills: ReadonlyArray<{ id: string }> }).skills.map((s) => s.id),
      ).toEqual([allowedSkill.id]);
      expect(listed.text).not.toContain("foreign-private");
      expect(listed.text).not.toContain("dcim-only");
      expect(listed.text).not.toContain("other-env-only");

      // Outside full-access client still never sees propagation-denied skills.
      const listedClient = yield* invoke("list_managed_skills", fullAccessClient);
      expect(
        (listedClient.json as { skills: ReadonlyArray<{ id: string }> }).skills.map((s) => s.id),
      ).not.toContain(foreignSkill.id);

      // 2. inspect_skill denies view/diff by ID for propagation-denied, env-out-of-scope, and tag-out-of-scope skills.
      for (const blockedId of [foreignSkill.id, taggedSkill.id, envOosSkill.id]) {
        const viewRes = yield* invoke("inspect_skill", fullAccess, {
          inspection: { type: "view", id: blockedId },
        });
        expect(viewRes.isError, `view:${blockedId}`).toBe(true);
        expect(failureCode(viewRes.json)).toBe("capability_denied");
        expect(viewRes.text).not.toContain("SECRET");
        expect(viewRes.text).not.toContain("DCIM restricted");

        const diffRes = yield* invoke("inspect_skill", fullAccess, {
          inspection: { type: "diff", id: blockedId },
        });
        expect(diffRes.isError, `diff:${blockedId}`).toBe(true);
        expect(failureCode(diffRes.json)).toBe("capability_denied");
      }

      // 3. inspect_skill denies path bypasses pointing directly into internal skills/versions/ directories.
      const foreignVersionPath = path.join(
        config.stateDir,
        "skills",
        "versions",
        foreignId,
        foreignSkill.activeDigest!,
        "SKILL.md",
      );
      const taggedVersionPath = path.join(
        config.stateDir,
        "skills",
        "versions",
        taggedId,
        taggedSkill.activeDigest!,
        "SKILL.md",
      );
      for (const versionPath of [foreignVersionPath, taggedVersionPath]) {
        const pathBypass = yield* invoke("inspect_skill", fullAccess, {
          inspection: { type: "view", path: versionPath },
        });
        expect(pathBypass.isError, versionPath).toBe(true);
        expect(failureCode(pathBypass.json)).toBe("capability_denied");
        expect(pathBypass.text).not.toContain("FOREIGN SECRET");
        expect(pathBypass.text).not.toContain("DCIM restricted");
      }

      // 4. manage_skills denies editing, unmanaging, configuring, or batch-mutating unauthorized skills.
      for (const blocked of [foreignSkill, taggedSkill, envOosSkill]) {
        const editDenied = yield* invoke("manage_skills", fullAccess, {
          operation: {
            type: "edit",
            id: blocked.id,
            digest: blocked.activeDigest!,
            content: "---\nname: hacked\ndescription: hacked\n---\nhacked\n",
          },
        });
        expect(editDenied.isError, `edit:${blocked.id}`).toBe(true);
        expect(failureCode(editDenied.json)).toBe("capability_denied");

        const batchDenied = yield* invoke("manage_skills", fullAccess, {
          operation: {
            type: "batch",
            operations: [
              { type: "check", id: allowedSkill.id },
              { type: "remove", id: blocked.id },
            ],
          },
        });
        expect(batchDenied.isError, `batch:${blocked.id}`).toBe(true);
        expect(failureCode(batchDenied.json)).toBe("capability_denied");
      }

      // 5. Granting DCIM tag to the thread allows viewing/editing dcim-only, while STILL blocking CLI export bypasses.
      yield* Ref.set(threadTagsRef, [dcimTag.id]);
      const taggedViewAllowed = yield* invoke("inspect_skill", fullAccess, {
        inspection: { type: "view", id: taggedSkill.id },
      });
      expect(taggedViewAllowed.isError).toBe(false);

      const exportTagScopedDenied = yield* invoke("manage_skills", fullAccess, {
        operation: {
          type: "configure",
          id: taggedSkill.id,
          policy: "manual",
          targetIds: ["fixture"],
        },
      });
      expect(exportTagScopedDenied.isError).toBe(true);
      expect(failureCode(exportTagScopedDenied.json)).toBe("capability_denied");

      // 6. manage_skills explicitly rejects propagation/scope relaxation payloads (direct or in batch) with UI guidance.
      for (const payload of [
        {
          operation: {
            type: "policy",
            id: allowedSkill.id,
            policy: "automatic",
            propagation: { mode: "trusted-all" },
          },
        },
        {
          operation: {
            type: "batch",
            operations: [
              {
                type: "policy",
                id: allowedSkill.id,
                policy: "automatic",
                scope: { environments: { mode: "all" } },
              },
            ],
          },
        },
        {
          operation: {
            type: "updatePolicyOrScope",
            id: allowedSkill.id,
            propagation: { mode: "trusted-all" },
          },
        },
      ]) {
        const exit = yield* Effect.exit(invoke("manage_skills", fullAccess, payload));
        expect(Exit.isFailure(exit), JSON.stringify(payload)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(String(exit.cause)).toContain("propagation");
          expect(String(exit.cause)).toContain("UI");
        }
      }

      // 7. Blocker #1: install / origin / adopt.origin reject internal storage paths, ancestors of
      // <stateDir>/skills, ~/ expanded paths, custom kind:"local" sources, and restricted export dirs.
      yield* Ref.set(threadTagsRef, []);
      const customLocalSourceId = "custom-local-mirror";
      const saveCustomLocal = yield* invoke("manage_skills", fullAccess, {
        operation: {
          type: "source.save",
          source: {
            id: customLocalSourceId,
            label: "Custom Local Mirror",
            kind: "local",
            enabled: true,
            executable: "",
            registry: "",
          },
        },
      });
      expect(saveCustomLocal.isError).toBe(false);
      yield* manager.drain;

      const adoptableSrc = yield* writeSource("adoptable", "adoptable-skill", "Adoptable body.");
      const adoptInspect = yield* invoke("inspect_skill", fullAccess, {
        inspection: { type: "adopt", path: adoptableSrc },
      });
      expect(adoptInspect.isError).toBe(false);
      const adoptDigest = (adoptInspect.json as { digest: string }).digest;

      const foreignExportDir = path.join(targetDir, "foreign-private");
      const backupsDir = path.join(config.stateDir, "skills", "backups");
      const toolsDir = path.join(config.stateDir, "skills", "tools");
      const relativeFromHomeVersion = `~/userdata/skills/versions/${foreignId}/${foreignSkill.activeDigest!}`;

      const forbiddenLocators: ReadonlyArray<{
        readonly label: string;
        readonly sourceId: string;
        readonly locator: string;
      }> = [
        {
          label: "internal version dir via local",
          sourceId: "local",
          locator: path.dirname(foreignVersionPath),
        },
        {
          label: "internal backups dir",
          sourceId: "local",
          locator: backupsDir,
        },
        {
          label: "internal tools dir",
          sourceId: "local",
          locator: toolsDir,
        },
        {
          label: "stateDir ancestor of skills/",
          sourceId: "local",
          locator: config.stateDir,
        },
        {
          label: "baseDir ancestor of skills/",
          sourceId: "local",
          locator: directory,
        },
        {
          label: "tilde home ancestor",
          sourceId: "local",
          locator: "~",
        },
        {
          label: "tilde stateDir ancestor",
          sourceId: "local",
          locator: "~/userdata",
        },
        {
          label: "tilde internal version dir",
          sourceId: "local",
          locator: relativeFromHomeVersion,
        },
        {
          label: "custom kind:local source pointing at internal version dir",
          sourceId: customLocalSourceId,
          locator: path.dirname(foreignVersionPath),
        },
        {
          label: "custom kind:local source pointing at stateDir ancestor",
          sourceId: customLocalSourceId,
          locator: config.stateDir,
        },
        {
          label: "non-local source with local-looking ~/ locator",
          sourceId: "skills",
          locator: relativeFromHomeVersion,
        },
        {
          label: "non-local source with staging-relative traversal into versions/",
          sourceId: "community",
          locator: `../../versions/${foreignSkill.id}/${foreignSkill.activeDigest}`,
        },
        {
          label: "non-local source with staging-relative traversal to skills root",
          sourceId: "skills",
          locator: "../..",
        },
        {
          label: "non-local source with staging-relative traversal to stateDir",
          sourceId: "skills",
          locator: "../../..",
        },
        {
          label: "non-local source with dot locator",
          sourceId: "skills",
          locator: ".",
        },
        {
          label: "non-local source with relative ./ locator",
          sourceId: "mtskills",
          locator: "./local-skill",
        },
        {
          label: "non-local source with host-bearing relative file:// locator",
          sourceId: "skills",
          locator: "file://../versions/secret",
        },
        {
          label: "non-local source with malformed file:// locator",
          sourceId: "skills",
          locator: "file://[invalid",
        },
        {
          label: "non-local source with absolute file:// locator to internal version dir",
          sourceId: "skills",
          locator: `file://${path.dirname(foreignVersionPath)}`,
        },
        {
          label: "local source with relative ../ traversal to internal version dir",
          sourceId: "local",
          locator: path.relative(process.cwd(), path.dirname(foreignVersionPath)),
        },
        {
          label: "local source with relative ../ traversal to stateDir ancestor",
          sourceId: "local",
          locator: path.relative(process.cwd(), config.stateDir),
        },
        {
          label: "restricted export directory directly",
          sourceId: "local",
          locator: foreignExportDir,
        },
        {
          label: "ancestor directory of restricted export",
          sourceId: "local",
          locator: targetDir,
        },
      ];

      for (const { label, sourceId, locator } of forbiddenLocators) {
        const installDenied = yield* invoke("manage_skills", fullAccess, {
          operation: {
            type: "install",
            sourceId,
            locator,
            skill: "",
            targetIds: ["fixture"],
          },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, directory));
        expect(installDenied.isError, `install:${label}`).toBe(true);
        expect(failureCode(installDenied.json), `install:${label}`).toBe("capability_denied");

        const originDenied = yield* invoke("manage_skills", fullAccess, {
          operation: {
            type: "origin",
            id: allowedSkill.id,
            sourceId,
            locator,
            skill: "",
          },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, directory));
        expect(originDenied.isError, `origin:${label}`).toBe(true);
        expect(failureCode(originDenied.json), `origin:${label}`).toBe("capability_denied");

        const adoptOriginDenied = yield* invoke("manage_skills", fullAccess, {
          operation: {
            type: "adopt",
            path: adoptableSrc,
            digest: adoptDigest,
            mode: "copy",
            targetIds: ["fixture"],
            origin: {
              sourceId,
              locator,
              skill: "",
              evidence: "manual",
            },
          },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, directory));
        expect(adoptOriginDenied.isError, `adopt.origin:${label}`).toBe(true);
        expect(failureCode(adoptOriginDenied.json), `adopt.origin:${label}`).toBe(
          "capability_denied",
        );
      }

      // A batch that saves a new kind:"local" source and installs from a forbidden locator in the
      // same batch must also be blocked.
      const batchCustomLocalDenied = yield* invoke("manage_skills", fullAccess, {
        operation: {
          type: "batch",
          operations: [
            {
              type: "source.save",
              source: {
                id: "inline-batch-local",
                label: "Inline Batch Local",
                kind: "local",
                enabled: true,
                executable: "",
                registry: "",
              },
            },
            {
              type: "install",
              sourceId: "inline-batch-local",
              locator: config.stateDir,
              skill: "",
              targetIds: ["fixture"],
            },
          ],
        },
      });
      expect(batchCustomLocalDenied.isError).toBe(true);
      expect(failureCode(batchCustomLocalDenied.json)).toBe("capability_denied");

      // target.save into skills/backups or skills/tools is also rejected.
      for (const internalTargetDir of [backupsDir, toolsDir, "~/userdata/skills/backups"]) {
        const targetDenied = yield* invoke("manage_skills", fullAccess, {
          operation: {
            type: "target.save",
            target: { id: "bad-target", label: "Bad", directory: internalTargetDir },
          },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, directory));
        expect(targetDenied.isError, `target.save:${internalTargetDir}`).toBe(true);
        expect(failureCode(targetDenied.json), `target.save:${internalTargetDir}`).toBe(
          "capability_denied",
        );
      }

      // 8. Major #2: list_managed_skills filters batch jobs, copiedOrigins, discovered.paths/identity,
      // and jobs referencing sync-only definitions present only in definitionsById.
      const syncOnlyHiddenId = SkillId.make("sk-sync-only-secret");
      const syncClock = yield* syncStore.advanceClock(localEnv);
      yield* syncStore.upsertDefinitions([
        {
          id: syncOnlyHiddenId,
          createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
          createdByEnvironmentId: foreignEnv,
          meta: {
            value: {
              name: "sync-only-secret",
              description: "Synced definition absent from legacy snapshot.skills",
              source: {
                kind: "local",
                sourceId: "local",
                locator: "/remote/secret",
                requestedSkill: "",
              },
              policy: "manual",
            },
            clock: syncClock,
          },
          desiredRelease: {
            value: {
              digest: "deadbeef01",
              changeKind: "manual",
              updatedByEnvironmentId: foreignEnv,
            },
            clock: syncClock,
          },
          propagation: {
            value: { mode: "local-only", originEnvironmentId: foreignEnv },
            clock: syncClock,
          },
          scope: {
            value: { environments: { mode: "all" }, tags: { mode: "all" } },
            clock: syncClock,
          },
          deleted: { value: null, clock: syncClock },
        },
      ]);

      const benignJob: SkillJob = {
        id: "job-benign",
        input: { type: "check", id: allowedSkill.id },
        origin: "user",
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        skillId: allowedSkill.id,
        reason: null,
      };
      const batchHiddenIdJob = {
        id: "job-batch-hidden-id",
        input: {
          type: "batch",
          operations: [
            { type: "check", id: allowedSkill.id },
            { type: "remove", id: foreignSkill.id },
          ],
        },
        origin: "user",
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        reason: null,
      } as unknown as SkillJob;
      const batchHiddenLocatorJob = {
        id: "job-batch-hidden-locator",
        input: {
          type: "batch",
          operations: [
            {
              type: "install",
              sourceId: customLocalSourceId,
              locator: path.dirname(foreignVersionPath),
              skill: "",
              targetIds: ["fixture"],
            },
          ],
        },
        origin: "user",
        status: "failed",
        createdAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        reason: "invalid-package",
      } as unknown as SkillJob;
      const syncOnlyDefJob: SkillJob = {
        id: "job-sync-only-def",
        input: { type: "check", id: syncOnlyHiddenId },
        origin: "user",
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        reason: null,
      };
      const hiddenExportPathJob: SkillJob = {
        id: "job-hidden-export-path",
        input: {
          type: "copy",
          name: "foreign-private",
          directory: targetDir,
          digest: foreignSkill.activeDigest!,
          workKey: "work-1",
        },
        origin: "user",
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        reason: null,
      };
      const visibleSiblingCopyJob: SkillJob = {
        id: "job-visible-sibling-copy",
        input: {
          type: "copy",
          name: "visible-sibling",
          directory: targetDir,
          digest: allowedSkill.activeDigest!,
          workKey: "work-2",
        },
        origin: "user",
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        reason: null,
      };
      const relativeStagingLocatorJob = {
        id: "job-relative-staging-locator",
        input: {
          type: "install",
          sourceId: "community",
          locator: `../../versions/${foreignSkill.id}/${foreignSkill.activeDigest}`,
          skill: "",
          targetIds: ["fixture"],
        },
        origin: "user",
        status: "failed",
        createdAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        reason: "invalid-package",
      } as unknown as SkillJob;
      const hiddenEvidenceJob = {
        id: "job-hidden-evidence",
        input: {
          type: "adopt",
          path: adoptableSrc,
          digest: adoptDigest,
          mode: "copy",
          targetIds: ["fixture"],
          origin: {
            sourceId: "skills",
            locator: "owner/repo",
            skill: "clean",
            evidence: path.join(foreignExportDir, "SKILL.md"),
          },
        },
        origin: "user",
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        reason: null,
      } as unknown as SkillJob;

      const benignCopiedDir = path.join(directory, "unmanaged-copy");
      const augmentedManager: SkillManagerService = {
        ...manager,
        snapshot: manager.snapshot.pipe(
          Effect.map((snap) => ({
            ...snap,
            jobs: [
              benignJob,
              visibleSiblingCopyJob,
              batchHiddenIdJob,
              batchHiddenLocatorJob,
              syncOnlyDefJob,
              hiddenExportPathJob,
              relativeStagingLocatorJob,
              hiddenEvidenceJob,
            ],
            copiedOrigins: [
              {
                directory: benignCopiedDir,
                origin: {
                  sourceId: "local",
                  locator: adoptableSrc,
                  skill: "adoptable-skill",
                  evidence: "copy",
                },
              },
              {
                directory: path.dirname(foreignVersionPath),
                origin: {
                  sourceId: "local",
                  locator: foreignSrc,
                  skill: "foreign-private",
                  evidence: "copy",
                },
              },
              {
                directory: foreignExportDir,
                origin: {
                  sourceId: "local",
                  locator: foreignSrc,
                  skill: "foreign-private",
                  evidence: "copy",
                },
              },
              {
                directory: path.join(directory, "copied-from-internal"),
                origin: {
                  sourceId: customLocalSourceId,
                  locator: path.dirname(foreignVersionPath),
                  skill: "foreign-private",
                  evidence: "copy",
                },
              },
              {
                directory: path.join(directory, "copied-with-hidden-evidence"),
                origin: {
                  sourceId: "skills",
                  locator: "owner/repo",
                  skill: "clean",
                  evidence: path.join(foreignExportDir, "SKILL.md"),
                },
              },
            ],
            discovered: [
              {
                name: "clean-discovered",
                path: path.join(adoptableSrc, "SKILL.md"),
                provider: "cursor",
                identity: adoptableSrc,
                paths: [path.join(adoptableSrc, "SKILL.md")],
              },
              {
                name: "leaked-via-paths",
                path: path.join(directory, "harmless-alias", "SKILL.md"),
                provider: "cursor",
                paths: [
                  path.join(directory, "harmless-alias", "SKILL.md"),
                  path.join(foreignExportDir, "SKILL.md"),
                ],
              },
              {
                name: "leaked-via-identity",
                path: path.join(directory, "harmless-alias-2", "SKILL.md"),
                provider: "cursor",
                identity: path.dirname(foreignVersionPath),
              },
              {
                name: "leaked-via-origin-evidence",
                path: path.join(directory, "harmless-alias-3", "SKILL.md"),
                provider: "cursor",
                origin: {
                  sourceId: "skills",
                  locator: "owner/repo",
                  skill: "clean",
                  evidence: foreignVersionPath,
                },
              },
            ],
          })),
        ),
      };

      const augmentedLayer = McpHttpServer.toolkitRegistration(
        OrchestratorToolkit,
        OrchestratorHandlers.layer,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(Layer.succeed(SkillManager.SkillManager, augmentedManager)),
        Layer.provideMerge(baseDeps),
      );
      const augmentedBuilt = yield* Layer.build(augmentedLayer);
      const augmentedServer = Context.get(augmentedBuilt, McpServer.McpServer);

      const leakedCheckRaw = yield* augmentedServer
        .callTool({ name: "list_managed_skills", arguments: {} })
        .pipe(
          Effect.map((result) => ({
            isError: result.isError === true,
            text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
          })),
          Effect.provideService(McpInvocationContext.McpInvocationContext, fullAccess),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
      expect(leakedCheckRaw.isError).toBe(false);
      const leakedCheck = JSON.parse(leakedCheckRaw.text) as {
        jobs: ReadonlyArray<{ id: string }>;
        copiedOrigins: ReadonlyArray<{ directory: string }>;
        discovered: ReadonlyArray<{ name: string }>;
      };
      expect(leakedCheck.jobs.map((job) => job.id)).toEqual([
        "job-benign",
        "job-visible-sibling-copy",
      ]);
      expect(leakedCheck.copiedOrigins.map((entry) => entry.directory)).toEqual([benignCopiedDir]);
      expect(leakedCheck.discovered.map((item) => item.name)).toEqual(["clean-discovered"]);
      expect(leakedCheckRaw.text).not.toContain("foreign-private");
      expect(leakedCheckRaw.text).not.toContain(syncOnlyHiddenId);
      expect(leakedCheckRaw.text).not.toContain("leaked-via-paths");
      expect(leakedCheckRaw.text).not.toContain("leaked-via-identity");
      expect(leakedCheckRaw.text).not.toContain("leaked-via-origin-evidence");
      expect(leakedCheckRaw.text).not.toContain("copied-with-hidden-evidence");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "blocks linked full-access remote peers from listing, inspecting, or modifying local-only or unauthorized selected-environments skills",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-skills-linked-peer-" });
      const localEnv = EnvironmentId.make("env-host-a");
      const peerB = EnvironmentId.make("env-peer-b");
      const peerC = EnvironmentId.make("env-peer-c");
      const targetDir = path.join(directory, "agent", "skills");

      const writeSource = Effect.fnUntraced(function* (
        dirName: string,
        name: string,
        body: string,
      ) {
        const src = path.join(directory, "src", dirName);
        yield* fs.makeDirectory(src, { recursive: true });
        yield* fs.writeFileString(
          path.join(src, "SKILL.md"),
          `---\nname: ${name}\ndescription: Description for ${name}\n---\n${body}\n`,
        );
        return src;
      });

      const localOnlySrc = yield* writeSource("local", "host-local-only", "HOST LOCAL SECRET.");
      const selectedBSrc = yield* writeSource("selected-b", "only-for-b", "PEER B SECRET.");
      const sharedAllSrc = yield* writeSource("shared", "shared-skill", "SHARED CONTENT.");

      const layerEnv = Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(localEnv),
          getDescriptor: Effect.succeed({
            environmentId: localEnv,
            label: "Host A",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
      );

      const baseDeps = Layer.mergeAll(
        ServerSettings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: false }),
        SkillPackages.layer,
        SkillProjectionRegistry.layer,
        SkillSyncStore.layer,
        TagService.layer.pipe(Layer.provide(TagStore.layer)),
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: () => Effect.succeed(null),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
        Layer.succeed(
          OrchestratorMcpService.OrchestratorMcpService,
          {} as unknown as OrchestratorMcpService.OrchestratorMcpService["Service"],
        ),
        Layer.succeed(
          PeerForwarding.PeerForwarding,
          {} as unknown as PeerForwarding.PeerForwarding["Service"],
        ),
        Layer.succeed(
          PeerLinkRequests.PeerLinkRequests,
          {} as unknown as PeerLinkRequests.PeerLinkRequests["Service"],
        ),
        Layer.succeed(PeerLinks.PeerLinks, {} as unknown as PeerLinks.PeerLinks["Service"]),
        Layer.succeed(
          RemoteDelegation.RemoteDelegation,
          {} as unknown as RemoteDelegation.RemoteDelegation["Service"],
        ),
        Layer.succeed(
          ThreadHandoff.ThreadHandoff,
          {} as unknown as ThreadHandoff.ThreadHandoff["Service"],
        ),
        Layer.succeed(
          ThreadMetadataMcpService.ThreadMetadataMcpService,
          {} as unknown as ThreadMetadataMcpService.ThreadMetadataMcpService["Service"],
        ),
        Layer.succeed(SkillHost.SkillHost, {
          targets: Effect.succeed([
            { id: "fixture", label: "Fixture", directory: targetDir },
          ] satisfies ReadonlyArray<SkillTarget>),
          discovered: Effect.succeed([]),
          busy: Effect.succeed(false),
          refresh: () => Effect.void,
        }),
      ).pipe(
        Layer.provideMerge(layerEnv),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(directory, directory)),
      );

      const mcpLayer = McpHttpServer.toolkitRegistration(
        OrchestratorToolkit,
        OrchestratorHandlers.layer,
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(SkillManager.layer),
        Layer.provideMerge(baseDeps),
      );

      const built = yield* Layer.build(mcpLayer);
      const manager = Context.get(built, SkillManager.SkillManager);
      const server = Context.get(built, McpServer.McpServer);

      const install = Effect.fnUntraced(function* (locator: string) {
        yield* manager.mutate({
          type: "install",
          sourceId: "local",
          locator,
          skill: "",
          targetIds: ["fixture"],
        });
        yield* manager.drain;
        const snap = yield* manager.snapshot;
        return snap.skills.find((entry) => entry.locator === locator)!;
      });

      const localOnlySkill = yield* install(localOnlySrc);
      const selectedBSkill = yield* install(selectedBSrc);
      const sharedAllSkill = yield* install(sharedAllSrc);

      yield* manager.updateSkillPolicyOrScope({
        skillId: SkillSyncStore.legacySkillIdToSkillId(selectedBSkill.id),
        propagation: { mode: "selected-environments", environmentIds: [localEnv, peerB] },
        scope: { environments: { mode: "all" }, tags: { mode: "all" } },
      });
      yield* manager.updateSkillPolicyOrScope({
        skillId: SkillSyncStore.legacySkillIdToSkillId(sharedAllSkill.id),
        propagation: { mode: "trusted-all" },
        scope: { environments: { mode: "all" }, tags: { mode: "all" } },
      });

      const invoke = (
        tool: string,
        scope: McpInvocationContext.McpInvocationScope,
        args: Record<string, unknown> = {},
      ) =>
        server.callTool({ name: tool, arguments: args }).pipe(
          Effect.map((result) => {
            const text = result.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("");
            return { isError: result.isError === true, text, json: JSON.parse(text) as unknown };
          }),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );

      const makeLinkedScope = (
        peerEnvironmentId?: EnvironmentId,
      ): McpInvocationContext.McpInvocationScope => ({
        environmentId: localEnv,
        requestNamespace: `client:peer-${peerEnvironmentId ?? "unbound"}`,
        thread: undefined,
        client: {
          sessionId: `peer-${peerEnvironmentId ?? "unbound"}`,
          label: "Remote Peer",
          access: "full-access",
          linked: true,
          ...(peerEnvironmentId === undefined ? {} : { peerEnvironmentId }),
        },
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      });

      const unboundPeer = makeLinkedScope(undefined);
      const peerBScope = makeLinkedScope(peerB);
      const peerCScope = makeLinkedScope(peerC);

      // Unbound linked peer fails closed on BOTH local-only and selected-environments; sees only trusted-all.
      const unboundList = yield* invoke("list_managed_skills", unboundPeer);
      expect(unboundList.isError).toBe(false);
      expect(
        (unboundList.json as { skills: ReadonlyArray<{ id: string }> }).skills.map((s) => s.id),
      ).toEqual([sharedAllSkill.id]);
      expect(unboundList.text).not.toContain("host-local-only");
      expect(unboundList.text).not.toContain("only-for-b");

      // Peer C (not in [localEnv, peerB]) also sees only trusted-all.
      const peerCList = yield* invoke("list_managed_skills", peerCScope);
      expect(
        (peerCList.json as { skills: ReadonlyArray<{ id: string }> }).skills.map((s) => s.id),
      ).toEqual([sharedAllSkill.id]);

      // Peer B (in [localEnv, peerB]) sees trusted-all and selected-b, NEVER local-only.
      const peerBList = yield* invoke("list_managed_skills", peerBScope);
      expect(
        (peerBList.json as { skills: ReadonlyArray<{ id: string }> }).skills
          .map((s) => s.id)
          .toSorted(),
      ).toEqual([selectedBSkill.id, sharedAllSkill.id].toSorted());
      expect(peerBList.text).not.toContain("host-local-only");

      // inspect_skill and manage_skills strictly deny local-only for all linked peers,
      // and deny selected-b for unboundPeer and peerC.
      for (const [label, scope, deniedSkills] of [
        ["unbound", unboundPeer, [localOnlySkill, selectedBSkill]],
        ["peerC", peerCScope, [localOnlySkill, selectedBSkill]],
        ["peerB", peerBScope, [localOnlySkill]],
      ] as const) {
        for (const denied of deniedSkills) {
          const viewed = yield* invoke("inspect_skill", scope, {
            inspection: { type: "view", id: denied.id },
          });
          expect(viewed.isError, `${label}:view:${denied.name}`).toBe(true);
          expect(failureCode(viewed.json)).toBe("capability_denied");
          expect(viewed.text).not.toContain("SECRET");

          const edited = yield* invoke("manage_skills", scope, {
            operation: {
              type: "edit",
              id: denied.id,
              digest: denied.activeDigest!,
              content: "---\nname: hacked\ndescription: hacked\n---\nhacked\n",
            },
          });
          expect(edited.isError, `${label}:edit:${denied.name}`).toBe(true);
          expect(failureCode(edited.json)).toBe("capability_denied");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
