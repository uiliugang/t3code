import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  ScheduledTask,
  ScheduledTaskUpsertInput,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);
const decodeScheduledTask = Schema.decodeUnknownSync(ScheduledTask);
const decodeUpsertInput = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);

describe("ScheduledTaskSchedule", () => {
  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

it.each(["literal", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);

describe("ScheduledTask tagIds", () => {
  const baseUpsert = {
    title: "Daily check",
    prompt: "Inspect status",
    enabled: true,
    schedule: { type: "interval" as const, everyMs: 60_000 },
    projectId: "project-1",
    workspaceStrategy: { type: "root" as const },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
  };

  const baseTask = {
    ...baseUpsert,
    id: "task-1",
    threadId: null,
    createdBy: "user" as const,
    creationSource: "web" as const,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never" as const,
    lastRunError: null,
    runCount: 0,
  };

  it("supports optional tagIds on ScheduledTask and ScheduledTaskUpsertInput", () => {
    expect(decodeScheduledTask(baseTask).tagIds).toBeUndefined();
    expect(decodeScheduledTask({ ...baseTask, tagIds: ["tag-dcim", "tag-web"] }).tagIds).toEqual([
      "tag-dcim",
      "tag-web",
    ]);
    expect(decodeUpsertInput(baseUpsert).tagIds).toBeUndefined();
    expect(decodeUpsertInput({ ...baseUpsert, tagIds: ["tag-dcim"] }).tagIds).toEqual(["tag-dcim"]);
    expect(() => decodeUpsertInput({ ...baseUpsert, tagIds: ["  "] })).toThrow();
  });
});
