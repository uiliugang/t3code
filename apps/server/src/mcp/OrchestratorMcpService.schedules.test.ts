import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);

it.effect("schedule_task creates and updates silentWhenNoOp tasks", () =>
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const projectId = ProjectId.make("project:silent-noop");
    const now = "2026-12-30T00:00:00.000Z";
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:silent-noop"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: now,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Silent task project",
        workspaceRoot: "/p/t3code-silent",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      },
    });
    const mcp = yield* Mcp.OrchestratorMcpService;
    const created = yield* mcp.scheduleTask(client, {
      projectId,
      prompt: "Check the build",
      schedule: { type: "interval", everyMs: 60_000 },
      silentWhenNoOp: true,
    });
    expect(created.silentWhenNoOp).toBe(true);
    const named = yield* mcp.listScheduledTasks(client, {
      projectId,
      scheduledTaskId: created.scheduledTaskId,
    });
    expect(named.tasks[0]?.silentWhenNoOp).toBe(true);

    // An update that omits the field keeps the stored setting.
    const kept = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId: created.scheduledTaskId,
      title: "Renamed watch",
    });
    expect(kept.silentWhenNoOp).toBe(true);
    expect(
      (yield* mcp.listScheduledTasks(client, {
        projectId,
        scheduledTaskId: created.scheduledTaskId,
      })).tasks[0]?.silentWhenNoOp,
    ).toBe(true);

    const cleared = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId: created.scheduledTaskId,
      silentWhenNoOp: false,
    });
    expect(cleared.silentWhenNoOp).toBeUndefined();
    expect(
      (yield* mcp.listScheduledTasks(client, {
        projectId,
        scheduledTaskId: created.scheduledTaskId,
      })).tasks[0]?.silentWhenNoOp,
    ).toBeUndefined();
  }).pipe(Effect.provide(Mcp.layer.pipe(Layer.provideMerge(layerCore)))),
);
