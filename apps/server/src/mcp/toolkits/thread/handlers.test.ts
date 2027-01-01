import { expect, it } from "@effect/vitest";
import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { layer as layerHandlers, normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("t3_queue edit keeps the context a person attached to the waiting message", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      adapterRegistry: ProviderAdapterRegistry.layerSingle({
        ...adapter,
        needsOwnTurn: () => Effect.succeed(true),
      }),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-edit"),
      title: "Queue edit",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    for (const [id, text] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
    yield* Fiber.join(running);
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const queuedRunId = runs.find((run) => run.userMessageId === "waiting")!.id;
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    const entries = yield* toolkit
      .handle("t3_queue", { action: "list", threadId })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(entries.at(-1)?.result).toMatchObject({ items: [{ queuedRunId, messageVersion: 1 }] });
    const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
    const targetRunId = runs.find((run) => run.userMessageId === "active")!.id;
    const promote = (state?: string) =>
      toolkit
        .handle("t3_queue", {
          action: "promote_to_steer",
          threadId,
          queuedRunId,
          targetRunId,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpClientInput.McpClientInput, { request }),
          Effect.provideService(
            McpSchema.McpRequestContext,
            McpSchema.McpRequestContext.of({
              clientId: 1,
              protocolVersion: "2026-07-28",
              clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              ...(state === undefined
                ? {}
                : {
                    inputResponses: { "restart-for-skill": { action: "accept" } },
                    requestState: state,
                  }),
            }),
          ),
        );
    yield* promote();
    const approval = (yield* Ref.get(request))?.requestState;
    expect(approval).toBeDefined();
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    const stale = yield* promote(approval);
    expect(stale.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* orchestrator.getThreadProjection(threadId)).runs).toEqual(runs);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");
    yield* edit("Run the tests");
    yield* promote();
    const renewed = (yield* Ref.get(request))?.requestState;
    expect(renewed).toBeDefined();
    expect(renewed).not.toEqual(approval);
    const confirmed = yield* promote(renewed);
    expect(confirmed.at(-1)?.result).toMatchObject({ sequence: expect.any(Number) });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});
